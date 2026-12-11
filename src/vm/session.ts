import {
  MemoryFs,
  checkSupport,
  createKernel,
  resetDataDisk,
  type BlockDevice,
  type InstanceStats,
  type KernelHandle,
  type NetSpec,
  type Pty,
} from 'unkernel/web';
import kernelUrl from 'unkernel/unkernel.wasm?url';
import { roomUrl, runRoomCommand } from '../room/commands';
import {
  RoomSession,
  connectionKey,
  type RoomHandlers,
  type RoomOwner,
} from '../room/session';
import { isRoomActive, type RoomSettings } from '../room/settings';
import { speak } from '../speech';
import type { AgentClient } from './agent';
import { DATA_DISK, DISTRO_URL, DNS_SERVERS, HOST_DIR } from './config';
import type { BootSettings } from './settings';

export interface GuestSize {
  cols: number;
  rows: number;
}

export interface GuestEvents {
  /** Everything the shell prints (bytes from a pty, text from a host port). */
  output: (data: string | Uint8Array) => void;
  /** The guest stopped on its own: poweroff, halt, panic or trap. */
  exit: (reason: string) => void;
  /** Kernel console output, kept for diagnostics only. */
  console: (line: string) => void;
}

export interface Guest {
  /** Memory the worker got, in MiB. */
  readonly memoryMiB: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Hand a host file to the guest; returns the path it has there. */
  putFile(name: string, bytes: Uint8Array): string;
  stats(): InstanceStats | null;
  /** Ask the guest to flush its file systems to the persistent disk. */
  sync(): Promise<void>;
  /**
   * Keep the guest running when this view goes away (an extension's side
   * panel): the next view attaches to the same session. Without it, App
   * shuts the guest down.
   */
  detach?(): void;
  /** Write a restored screen after the terminal was cleared (an attached view). */
  restore?(): void;
  shutdown(): Promise<void>;
  /** Stop the guest, wipe its persistent disk and reload the page. */
  wipe(): Promise<void>;
}

export class UnsupportedBrowserError extends Error {}

/** Where the kernel runs, and where its distro image comes from. */
export interface GuestHost {
  /** A worker of unkernel's own (cross-origin isolated pages) or this thread. */
  worker?: boolean;
  /** `DISTRO_URL`, or a read-only disk the host already has (inline only). */
  distro?: BlockDevice | string;
  /** What `wipe()` reloads; a worker has no page to reload. */
  reload?: () => void;
  /**
   * The `/mnt/host` file system, handed to the caller that boots in the same
   * thread. The extension uses it to serve MCP over two files (see
   * `extension/src/mcp/host-fs.ts`); a plain page passes nothing.
   */
  watchHost?: (host: MemoryFs) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function pump(
  pty: Pty,
  onChunk: (chunk: Uint8Array) => void,
  events: GuestEvents,
): Promise<void> {
  const reader = pty.output.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        onChunk(value);
        events.output(value);
      }
    }
  } catch {
    // The pty errored (the guest died); `ended` says why.
  }
}

/** Boot the guest and start a login shell on a pty. */
export async function bootGuest(
  events: GuestEvents,
  size: GuestSize,
  boot: BootSettings,
  hostOptions: GuestHost = {},
): Promise<Guest> {
  const {
    worker = true,
    distro = DISTRO_URL,
    reload = () => location.reload(),
    watchHost,
  } = hostOptions;
  const support = await checkSupport();
  if (!support.ok) {
    throw new UnsupportedBrowserError(
      `This browser cannot run the Linux guest:\n${support.problems.join('\n')}`,
    );
  }

  const host = new MemoryFs();
  watchHost?.(host);
  const net: NetSpec = {
    kind: 'net',
    backend: { kind: 'wisp', servers: boot.servers },
  };

  // A page's main thread cannot host several CPUs (each needs its own thread
  // on shared memory), so the default is unkernel's worker. An inline kernel
  // can take a read-only disk the host already has, which is how the extension
  // boots from its bundled image.
  const vm: KernelHandle = await createKernel({
    kernel: kernelUrl,
    distro,
    disks: [{ kind: 'data', template: 'bundled', name: DATA_DISK }],
    net,
    mounts: { [HOST_DIR]: host },
    cpus: boot.cpus,
    memoryMiB: boot.memoryMiB,
    worker,
    log: (message) => console.debug('[unkernel]', message),
    onDiskError: (_index, error) => console.error('disk write failed:', error),
  });

  // The kernel console is noise for a user, but the only clue when boot fails.
  let consoleTail: string[] = [];
  vm.onOutput((bytes) => {
    const text = new TextDecoder().decode(bytes);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      consoleTail = [...consoleTail.slice(-49), line];
      events.console(line);
    }
  });

  let pty: Pty;
  try {
    pty = await vm.spawn(undefined, undefined, { cols: size.cols, rows: size.rows });
  } catch (error) {
    const tail = consoleTail.slice(-8).join('\n');
    await vm.stop().catch(() => {});
    throw new Error(`${(error as Error).message}${tail ? `\n\n${tail}` : ''}`);
  }

  // The guest's prompt script reads the terminal while it measures the cursor
  // (DSR), so keystrokes typed before the shell reads are swallowed. Send an
  // empty line until the pty answers with a fresh prompt: from then on input
  // lands in the shell.
  let chunks = 0;
  void pump(
    pty,
    () => {
      chunks += 1;
    },
    events,
  );
  const deadline = Date.now() + 8000;
  while (chunks === 0 && Date.now() < deadline) await sleep(50);
  while (Date.now() < deadline) {
    const before = chunks;
    await pty.write('\n').catch(() => {});
    await sleep(120);
    if (chunks > before) break;
  }

  // The stack answers the guest's DNS itself with placeholder addresses and
  // DHCP advertises it as the resolver, so a name never leaves the guest.
  // Public resolvers are reached over Wisp's UDP (the guest is a normal client
  // there), and the guest then sees the addresses a name really has (a
  // fetcher that refuses a non-public answer works). DHCP has run by now and
  // does not renew, so this is the session's last word on the file.
  if (DNS_SERVERS.length) {
    const conf = DNS_SERVERS.map((server) => `nameserver ${server}\\n`).join('');
    await vm
      .exec('sh', ['-c', `printf '${conf}' > /etc/resolv.conf`], { user: 'root' })
      .catch((error) => events.console(`resolv.conf: ${(error as Error).message}`));
  }

  void pty.ended.then(
    (end) => events.exit(end.type === 'exit' ? `exit ${end.code}` : end.type),
    (error) => events.exit(error instanceof Error ? error.message : String(error)),
  );

  return {
    memoryMiB: vm.memoryMiB,
    write: (data) => {
      void pty.write(data).catch(() => {});
    },
    resize: (cols, rows) => pty.resize(cols, rows),
    putFile: (name, bytes) => {
      const path = `${HOST_DIR}/${name}`;
      host.writeFile(path, bytes);
      return path;
    },
    stats: () => {
      try {
        return vm.stats();
      } catch {
        return null;
      }
    },
    sync: async () => {
      await vm.sync({ timeout: 2000 }).catch(() => {});
    },
    shutdown: async () => {
      await pty.close().catch(() => {});
      await vm.sync({ timeout: 2000 }).catch(() => {});
      await vm.stop().catch(() => {});
    },
    wipe: async () => {
      await pty.close().catch(() => {});
      await vm.sync({ timeout: 2000 }).catch(() => {});
      await vm.stop().catch(() => {});
      await resetDataDisk({ name: DATA_DISK });
      reload();
    },
  };
}

/**
 * The browser tools belong to the extension: its offscreen document is what
 * serves them, and a page has no host behind it.
 */
export function ownAgent(): AgentClient | null {
  return null;
}

/**
 * The room this page owns: `App`'s transport module is swapped for the
 * extension's, whose rooms outlive the view. A page has no host behind it, so
 * `release()` ends the subscription and the next view joins afresh.
 */
export function ownRoom(handlers: RoomHandlers, write: (data: string) => void): RoomOwner {
  let session: RoomSession | null = null;
  let joined = '';
  let speech: RoomSettings | null = null;

  const stop = () => {
    session?.stop();
    session = null;
    joined = '';
  };

  return {
    sync: (settings) => {
      speech = settings;
      if (!isRoomActive(settings)) {
        stop();
        return;
      }
      const key = connectionKey(settings);
      if (session && key === joined) return;
      stop();
      joined = key;
      session = new RoomSession(settings, {
        onState: handlers.onState,
        onMessage: (message) => {
          // A link is not read aloud, and this page has no browser to open it in.
          if (speech?.tts && !roomUrl(message)) speak(message.text, speech.ttsSpeed);
          // A `#` line from another member is typed into the guest and run.
          runRoomCommand(message, write);
          handlers.onMessage(message);
        },
      });
      session.start();
    },
    send: async (text) => {
      if (!session) throw new Error('the room is not connected');
      await session.send(text);
    },
    release: stop,
  };
}
