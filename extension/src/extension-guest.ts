/**
 * The extension's view of the guest. The kernel lives in the extension's
 * offscreen document, which outlives this side panel: closing the panel only
 * drops this port, and the next view attaches to the same session. The web app
 * keeps `src/vm/session.ts`.
 */
import type { InstanceStats } from 'unkernel/web';
import type { RoomHandlers, RoomMessage, RoomOwner, RoomState } from '../../src/room/session';
import type { RoomSettings } from '../../src/room/settings';
import type { AgentClient, AgentReply } from '../../src/vm/agent';
import { HOST_DIR } from '../../src/vm/config';
import type { BootSettings } from '../../src/vm/settings';
import type { Guest, GuestEvents, GuestSize } from '../../src/vm/session';

const PORT_NAME = 'almosterm.guest';
/** Where the browser tools are asked for (`extension/src/mcp/core.ts`). */
const AGENT_PORT = 'almosterm.agent';
/** One `#mcp` line should not hang a terminal. */
const AGENT_TIMEOUT_MS = 10_000;
/** How long to wait for a host to answer a fresh port (it may be loading). */
const ATTACH_MS = 500;
/** Attempts while the offscreen document is being created. */
const ATTACH_ATTEMPTS = 40;

interface ReadyMessage {
  type: 'ready';
  memoryMiB: number;
  restore: string;
  stats: InstanceStats | null;
}
interface AttachedMessage {
  type: 'attached';
}
interface ErrorMessage {
  type: 'error';
  message: string;
}
interface OutputMessage {
  type: 'output';
  text: string;
}
interface ExitMessage {
  type: 'exit';
  reason: string;
}
interface StatsMessage {
  type: 'stats';
  stats: InstanceStats;
}
interface DoneMessage {
  type: 'done';
  id: number;
}
type HostMessage =
  | AttachedMessage
  | ReadyMessage
  | ErrorMessage
  | OutputMessage
  | ExitMessage
  | StatsMessage
  | DoneMessage;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function bootGuest(
  events: GuestEvents,
  size: GuestSize,
  boot: BootSettings,
): Promise<Guest> {
  await ensureHost();

  let stats: InstanceStats | null = null;
  let restore = '';
  let settled = false;
  /** This view let go (a panel close); a disconnect is not a guest failure. */
  let detached = false;
  let port: chrome.runtime.Port | null = null;
  const pending = new Map<number, () => void>();

  let onReady!: (message: ReadyMessage) => void;
  let onError!: (error: Error) => void;
  const opened = new Promise<ReadyMessage>((resolve, reject) => {
    onReady = resolve;
    onError = reject;
  });

  const deliver = (message: HostMessage): void => {
    switch (message.type) {
      case 'ready':
        if (settled) return;
        settled = true;
        restore = message.restore;
        stats = message.stats ?? null;
        onReady(message);
        break;
      case 'error':
        if (!settled) {
          settled = true;
          onError(new Error(message.message));
          return;
        }
        events.exit(message.message);
        break;
      case 'output':
        events.output(message.text);
        break;
      case 'exit':
        events.exit(message.reason);
        break;
      case 'stats':
        stats = message.stats;
        break;
      case 'done':
        pending.get(message.id)?.();
        pending.delete(message.id);
        break;
    }
  };

  // The offscreen document is created by the service worker on demand; a port
  // opened before its script runs gets no answer, so try again.
  for (let attempt = 0; attempt < ATTACH_ATTEMPTS; attempt++) {
    const candidate = chrome.runtime.connect({ name: PORT_NAME });
    const answer = await new Promise<HostMessage | null>((resolve) => {
      let finished = false;
      const finish = (message: HostMessage | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        candidate.onMessage.removeListener(listener);
        candidate.onDisconnect.removeListener(gone);
        resolve(message);
      };
      const listener = (message: unknown) => {
        const typed = message as HostMessage;
        if (typed.type === 'attached' || typed.type === 'ready' || typed.type === 'error') {
          finish(typed);
        }
      };
      const gone = () => finish(null);
      candidate.onMessage.addListener(listener);
      candidate.onDisconnect.addListener(gone);
      const timer = setTimeout(() => finish(null), ATTACH_MS);
      candidate.postMessage({ type: 'attach', size, boot });
    });

    if (!answer) {
      try {
        candidate.disconnect();
      } catch {
        // already gone
      }
      await sleep(150);
      continue;
    }

    // Keep listening for this port; the handshake may already have been the
    // first real message (ready on a live session, or an error).
    candidate.onMessage.addListener((message: unknown) => {
      const typed = message as HostMessage;
      if (typed.type !== 'attached') deliver(typed);
    });
    candidate.onDisconnect.addListener(() => {
      for (const resolve of pending.values()) resolve();
      pending.clear();
      if (!settled) {
        settled = true;
        onError(new Error('the guest host closed the connection'));
      } else if (!detached) {
        events.exit('the guest host stopped');
      }
    });
    port = candidate;
    deliver(answer);
    break;
  }

  if (!port) throw new Error('the guest host is not running');

  const channel = port;
  const disconnect = () => {
    detached = true;
    try {
      channel.disconnect();
    } catch {
      // already gone
    }
  };

  let ready: ReadyMessage;
  try {
    ready = await opened;
  } catch (error) {
    disconnect();
    throw error;
  }

  const request = (type: 'sync' | 'shutdown' | 'wipe'): Promise<void> => {
    const id = nextRequest++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      channel.postMessage({ type, id });
    });
  };

  return {
    memoryMiB: ready.memoryMiB,
    restore: () => {
      const screen = restore;
      restore = '';
      if (screen) events.output(screen);
    },
    detach: disconnect,
    write: (data) => channel.postMessage({ type: 'input', data }),
    resize: (cols, rows) => channel.postMessage({ type: 'resize', cols, rows }),
    putFile: (name, bytes) => {
      // FIFO: the file lands before the keystrokes typed after the drop.
      channel.postMessage({ type: 'file', name, bytes: toBase64(bytes) });
      return `${HOST_DIR}/${name}`;
    },
    stats: () => stats,
    sync: () => request('sync'),
    shutdown: async () => {
      await request('shutdown');
      disconnect();
    },
    wipe: async () => {
      await request('wipe');
      disconnect();
      location.reload();
    },
  };
}

let nextRequest = 0;

/**
 * The room in the guest host's hands. The host owns the subscription, so it
 * keeps it joined (and speaks, and runs `#` lines) while no view is open; this
 * module only relays settings and the frames the host reports back.
 */
export function ownRoom(handlers: RoomHandlers, _write: (data: string) => void): RoomOwner {
  // The host runs room commands itself (`_write`): it owns the pty.
  let live = true;
  const listener = (message: unknown): void => {
    if (!live) return;
    const typed = message as { type?: string; state?: RoomState; message?: RoomMessage } | null;
    if (typed?.type === 'room.state' && typed.state) handlers.onState(typed.state);
    else if (typed?.type === 'room.message' && typed.message) handlers.onMessage(typed.message);
  };
  chrome.runtime.onMessage.addListener(listener);

  return {
    sync: (settings: RoomSettings) => {
      // The host may not exist yet (a fresh browser): it is what keeps the room.
      void ensureHost()
        .then(() => chrome.runtime.sendMessage({ type: 'room.sync', settings }))
        .catch(() => {});
    },
    send: async (text) => {
      const reply = (await chrome.runtime.sendMessage({ type: 'room.send', text })) as
        | { error?: string }
        | undefined;
      if (reply?.error) throw new Error(reply.error);
    },
    release: () => {
      live = false;
      chrome.runtime.onMessage.removeListener(listener);
    },
  };
}

async function ensureHost(): Promise<void> {
  let reply: { ok?: boolean; error?: string } | undefined;
  try {
    reply = await chrome.runtime.sendMessage({ type: 'guest.ensure' });
  } catch (error) {
    throw new Error(`the guest host could not start: ${describe(error)}`);
  }
  if (reply?.error) throw new Error(`the guest host could not start: ${reply.error}`);
}

/**
 * The browser tools, through a port of their own: the MCP server is in the
 * offscreen document, which is also why `#mcp` works with the panel reopened.
 */
export function ownAgent(): AgentClient {
  return { request: (method, params) => askAgent(method, params ?? {}) };
}

let agentPort: chrome.runtime.Port | null = null;
const waiting = new Map<number, (reply: AgentReply) => void>();
let agentId = 0;

async function askAgent(method: string, params: Record<string, unknown>): Promise<AgentReply> {
  await ensureHost();
  const port = connectAgent();
  const id = ++agentId;
  return await new Promise<AgentReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method}: the browser tools did not answer in ${AGENT_TIMEOUT_MS} ms`));
    }, AGENT_TIMEOUT_MS);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    port.postMessage({ jsonrpc: '2.0', id, method, params });
  });
}

function connectAgent(): chrome.runtime.Port {
  if (agentPort) return agentPort;
  const port = chrome.runtime.connect({ name: AGENT_PORT });
  port.onMessage.addListener((message: unknown) => {
    const reply = message as AgentReply & { id?: unknown };
    const id = typeof reply.id === 'number' ? reply.id : -1;
    const settle = waiting.get(id);
    if (!settle) return;
    waiting.delete(id);
    settle(reply);
  });
  port.onDisconnect.addListener(() => {
    if (agentPort === port) agentPort = null;
    for (const [id, settle] of waiting) {
      waiting.delete(id);
      settle({ error: { code: -32000, message: 'the browser tools closed the session' } });
    }
  });
  agentPort = port;
  return port;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}