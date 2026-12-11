/**
 * The guest's home. This offscreen document outlives the side panel: closing
 * the panel drops a port, the pty and its output keep going here. A view
 * attaches over `almosterm.guest`, gets the screen serialized from a headless
 * xterm mirror, then receives live output.
 *
 * The kernel itself runs in `kernel-worker.ts` (the module worker it needs);
 * this document only mirrors output and moves messages.
 */
import { Terminal } from 'xterm';
import { SerializeAddon } from 'xterm-addon-serialize';
import type { InstanceStats } from 'unkernel/web';
import { roomUrl, runRoomCommand } from '../../src/room/commands';
import { McpSession } from './mcp/core';
import {
  RoomSession,
  connectionKey,
  type RoomMessage,
  type RoomState,
} from '../../src/room/session';
import { isRoomActive, type RoomSettings } from '../../src/room/settings';
import { speak } from '../../src/speech';
import type { BootSettings } from '../../src/vm/settings';

const PORT_NAME = 'almosterm.guest';
/** Where the browser tools are asked for; see `mcp/core.ts`. */
const AGENT_PORT = 'almosterm.agent';
/** Rows kept for a reattaching view; the panel's own terminal keeps more. */
const SCROLLBACK = 1000;

interface Size {
  cols: number;
  rows: number;
}

type PanelMessage =
  | { type: 'attach'; size: Size; boot: BootSettings }
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'file'; name: string; bytes: string }
  | { type: 'sync'; id: number }
  | { type: 'shutdown'; id: number }
  | { type: 'wipe'; id: number };

interface OutputChunk {
  type: 'output';
  chunk: Uint8Array;
}
type KernelMessage =
  | { type: 'ready'; memoryMiB: number }
  /** One JSON-RPC request the guest wrote to `/mnt/host/mcp/req`. */
  | { type: 'mcp.request'; line: string }
  | { type: 'error'; message: string }
  | OutputChunk
  | { type: 'exit'; reason: string }
  | { type: 'stats'; stats: InstanceStats }
  | { type: 'done'; id: number };

const ports = new Set<chrome.runtime.Port>();
/** Sessions of the browser tools: a port is the client, so they die with it. */
const agents = new Set<McpSession>();
/** The one session the guest's `/mnt/host/mcp` files belong to. */
let guestSession: McpSession | null = null;
/** The room's session: it may open a URL and nothing else. */
let roomSession: McpSession | null = null;
/** What a room member is allowed to ask for; a broadcast is not the guest. */
const ROOM_TOOLS = ['open_url'] as const;
/** Ports that sent `attach` (a view that knows its size and boot settings). */
const attached = new Set<chrome.runtime.Port>();

let kernel: Worker | null = null;
let mirror: Terminal | null = null;
let serializer: SerializeAddon | null = null;
let decoder = new TextDecoder();
let size: Size = { cols: 80, rows: 24 };
let memoryMiB = 0;
let ready = false;
/** A view has already shown this session; a later attach gets its screen. */
let delivered = false;
let exited: string | null = null;
let stats: InstanceStats | null = null;
let closing = false;

/** The room, joined here because the guest it feeds lives here. */
let room: RoomSession | null = null;
let joined = '';
/** Settings as the view last sent them (speech reads this at message time). */
let roomSettings: RoomSettings | null = null;
let roomState: RoomState = { status: 'off' };

// Keystrokes captured in the page (the shortcut's fallback), and the room's
// settings, come in here.
chrome.runtime.onMessage.addListener((message: unknown, _sender, respond) => {
  const typed = message as {
    type?: string;
    data?: string;
    text?: string;
    settings?: RoomSettings;
  } | null;

  if (typed?.type === 'guest.input' && typeof typed.data === 'string' && kernel && !closing) {
    kernel.postMessage({ type: 'input', data: typed.data });
    return;
  }

  if (typed?.type === 'room.sync' && typed.settings) {
    syncRoom(typed.settings);
    return;
  }

  if (typed?.type === 'room.send' && typeof typed.text === 'string') {
    const session = room;
    if (!session) {
      respond({ error: 'the room is not connected' });
      return;
    }
    session.send(typed.text).then(
      () => respond({ ok: true }),
      (error: unknown) => respond({ error: describe(error) }),
    );
    return true;
  }
});

chrome.runtime.onConnect.addListener((port: chrome.runtime.Port) => {
  if (port.name === AGENT_PORT) {
    attachAgent(port);
    return;
  }
  if (port.name !== PORT_NAME) return;
  ports.add(port);
  port.postMessage({ type: 'attached' });
  port.onMessage.addListener((message: unknown) => onPanel(port, message as PanelMessage));
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    attached.delete(port);
  });
});

/**
 * One MCP session per port. A page is a trusted local caller, so it gets every
 * tool; the guest and (later) the room will narrow that with `allow`.
 */
function attachAgent(port: chrome.runtime.Port): void {
  const session = new McpSession({
    label: 'page',
    control: { call: controlCall },
    send: (message) => port.postMessage(message),
  });
  agents.add(session);
  port.onMessage.addListener((message: unknown) => session.receive(message));
  port.onDisconnect.addListener(() => {
    agents.delete(session);
    session.close();
  });
}

/**
 * The guest's session: `/mnt/host/mcp/req` → this → `/mnt/host/mcp/res`. It
 * outlives any request, because a session is where `snapshot` keeps the tree it
 * diffs against.
 */
function guestAgent(): McpSession {
  guestSession ??= new McpSession({
    label: 'guest',
    control: { call: controlCall },
    send: (message) => kernel?.postMessage({ type: 'mcp.reply', line: JSON.stringify(message) }),
  });
  return guestSession;
}

/**
 * The room's session. Narrow on purpose: a frame from the room may open a tab
 * (`open_url`) and nothing else — the guest's agent is trusted like a local `#`
 * line, a room member is only trusted with a URL.
 */
function roomAgent(): McpSession {
  roomSession ??= new McpSession({
    label: 'room',
    control: { call: controlCall },
    allow: ROOM_TOOLS,
    // There is no caller to answer: the tab opening is the reply.
    send: (message) => {
      const error = (message as { error?: { message?: string } }).error;
      if (error) console.warn(`room: could not open a url — ${error.message}`);
    },
  });
  return roomSession;
}

/** `open_url` over the room's session, for a frame that was only a URL. */
function openRoomUrl(url: string): void {
  roomAgent().receive({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'open_url', arguments: { url } },
  });
}

/** One tool call's worth of service-worker work; see `control.ts`. */
async function controlCall(method: string, args?: Record<string, unknown>): Promise<unknown> {
  const reply = await chrome.runtime.sendMessage({ type: 'control.call', method, args: args ?? {} });
  if (!reply) throw new Error('the service worker did not answer');
  if (reply.ok !== true) throw new Error(reply.error ?? 'the tool failed');
  return reply.value ?? null;
}

function onPanel(port: chrome.runtime.Port, message: PanelMessage): void {
  if (message.type === 'attach') {
    size = message.size;
    attached.add(port);
    if (mirror) resizeMirror();
    if (!kernel) start(message.boot);
    else if (exited !== null) {
      sendReady(port);
      send(port, { type: 'exit', reason: exited });
    } else if (ready) sendReady(port);
    return;
  }

  if (!kernel || closing) return;

  switch (message.type) {
    case 'input':
      kernel.postMessage({ type: 'input', data: message.data });
      break;
    case 'resize':
      size = { cols: message.cols, rows: message.rows };
      resizeMirror();
      kernel.postMessage({ type: 'resize', cols: message.cols, rows: message.rows });
      break;
    case 'file':
      kernel.postMessage({ type: 'file', name: message.name, bytes: fromBase64(message.bytes) });
      break;
    case 'sync':
      kernel.postMessage({ type: 'sync', id: message.id });
      break;
    case 'shutdown':
    case 'wipe':
      closing = true;
      kernel.postMessage({ type: message.type, id: message.id });
      break;
  }
}

function start(boot: BootSettings): void {
  mirror = new Terminal({
    cols: size.cols,
    rows: size.rows,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });
  serializer = new SerializeAddon();
  mirror.loadAddon(serializer);
  decoder = new TextDecoder();

  kernel = new Worker(new URL('./kernel-worker.ts', import.meta.url), { type: 'module' });
  kernel.onmessage = ({ data }: MessageEvent<KernelMessage>) => onKernel(data);
  kernel.onerror = (event) => fail(event.message || 'the kernel worker failed to start');
  kernel.postMessage({
    type: 'boot',
    size,
    boot,
    distroUrl: new URL('distros/alpine.erofs', document.baseURI).href,
  });
}

function onKernel(message: KernelMessage): void {
  switch (message.type) {
    case 'ready':
      memoryMiB = message.memoryMiB;
      ready = true;
      for (const port of attached) sendReady(port);
      break;
    case 'mcp.request':
      guestAgent().receive(message.line);
      break;
    case 'output': {
      const text = decoder.decode(message.chunk, { stream: true });
      mirror?.write(text);
      broadcast({ type: 'output', text });
      break;
    }
    case 'exit':
      exited = message.reason;
      broadcast({ type: 'exit', reason: message.reason });
      break;
    case 'stats':
      stats = message.stats;
      broadcast({ type: 'stats', stats: message.stats });
      break;
    case 'error':
      fail(message.message);
      break;
    case 'done':
      broadcast({ type: 'done', id: message.id });
      if (closing) reset();
      break;
  }
}

/** The screen a new view should show: nothing for its first sight of the session,
 * the mirrored buffer (plus scrollback) for a view that reattaches. */
function sendReady(port: chrome.runtime.Port): void {
  const restore = delivered ? (serializer?.serialize({ scrollback: SCROLLBACK }) ?? '') : '';
  delivered = true;
  send(port, { type: 'ready', memoryMiB, restore, stats });
}

/** Join, switch or leave the room to match what the view sent. */
function syncRoom(settings: RoomSettings): void {
  roomSettings = settings;
  if (!isRoomActive(settings)) {
    stopRoom();
    setRoomState({ status: 'off' });
    return;
  }

  const key = connectionKey(settings);
  if (room && key === joined) {
    // The same channel: a view that just opened only needs what it missed.
    tellViews({ type: 'room.state', state: roomState });
    return;
  }

  stopRoom();
  joined = key;
  room = new RoomSession(settings, { onState: setRoomState, onMessage: onRoomMessage });
  room.start();
}

function onRoomMessage(message: RoomMessage): void {
  const settings = roomSettings;
  // A frame that is only a URL opens that page in the user's browser, and is
  // not read aloud: a link spelled out loud helps nobody, and it is the one
  // frame the browser answers itself.
  const url = roomUrl(message);
  // The title is the sender or a bark headline: the body is what to hear.
  if (settings?.tts && !url) speak(message.text, settings.ttsSpeed);
  if (url) openRoomUrl(url);
  // A `#` line runs here, so a phone can drive the guest with no view open.
  if (kernel && !closing) {
    runRoomCommand(message, (data) => kernel?.postMessage({ type: 'input', data }));
  }
  tellViews({ type: 'room.message', message });
}

function setRoomState(state: RoomState): void {
  roomState = state;
  tellViews({ type: 'room.state', state });
}

function stopRoom(): void {
  room?.stop();
  room = null;
  joined = '';
  roomSession?.close();
  roomSession = null;
}

/** Room news for whichever panel is open; no panel is not an error. */
function tellViews(message: unknown): void {
  chrome.runtime.sendMessage(message).then(
    () => {},
    () => {},
  );
}

function fail(message: string): void {
  broadcast({ type: 'error', message });
  reset();
}

/** Drop the session so the next attach boots a new one (a failed boot, or a
 * shutdown/wipe whose `done` the panel already has). */
function reset(): void {
  kernel?.terminate();
  kernel = null;
  // The next guest gets a fresh file bridge and a session with no memories.
  guestSession?.close();
  guestSession = null;
  mirror?.dispose();
  mirror = null;
  serializer = null;
  decoder = new TextDecoder();
  ready = false;
  delivered = false;
  exited = null;
  stats = null;
  memoryMiB = 0;
  closing = false;
  attached.clear();
}

function resizeMirror(): void {
  try {
    mirror?.resize(size.cols, size.rows);
  } catch {
    // a torn-down terminal
  }
}

function send(port: chrome.runtime.Port, message: unknown): void {
  try {
    port.postMessage(message);
  } catch {
    ports.delete(port);
    attached.delete(port);
  }
}

function broadcast(message: unknown): void {
  for (const port of ports) send(port, message);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
