/**
 * The extension's view of the guest. The kernel runs inline in a worker of
 * ours, so the panel keeps rendering while the guest computes; the page and
 * the worker talk in messages. The web app keeps `src/vm/session.ts`.
 */
import type { InstanceStats } from 'unkernel/web';
import { HOST_DIR } from '../../src/vm/config';
import type { BootSettings } from '../../src/vm/settings';
import type { Guest, GuestEvents, GuestSize } from '../../src/vm/session';

interface ReadyMessage {
  type: 'ready';
  memoryMiB: number;
}
interface ErrorMessage {
  type: 'error';
  message: string;
}
interface OutputMessage {
  type: 'output';
  chunk: Uint8Array;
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
type WorkerMessage = ReadyMessage | ErrorMessage | OutputMessage | ExitMessage | StatsMessage | DoneMessage;

export async function bootGuest(
  events: GuestEvents,
  size: GuestSize,
  boot: BootSettings,
): Promise<Guest> {
  const worker = new Worker(new URL('./kernel-worker.ts', import.meta.url), { type: 'module' });
  let stats: InstanceStats | null = null;
  let settled = false;

  let onReady!: (memoryMiB: number) => void;
  let onError!: (error: Error) => void;
  const opened = new Promise<number>((resolve, reject) => {
    onReady = resolve;
    onError = reject;
  });

  worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
    switch (data.type) {
      case 'ready':
        settled = true;
        onReady(data.memoryMiB);
        break;
      case 'error':
        if (settled) {
          events.exit(data.message);
          break;
        }
        settled = true;
        onError(new Error(data.message));
        break;
      case 'output':
        events.output(data.chunk);
        break;
      case 'exit':
        events.exit(data.reason);
        break;
      case 'stats':
        stats = data.stats;
        break;
    }
  };
  worker.onerror = (event) => {
    const message = event.message || 'the kernel worker failed to start';
    if (settled) {
      events.exit(message);
      return;
    }
    settled = true;
    onError(new Error(message));
  };

  worker.postMessage({
    type: 'boot',
    size,
    boot,
    distroUrl: new URL('distros/alpine.erofs', document.baseURI).href,
  });

  const memoryMiB = await opened.catch((error: Error) => {
    worker.terminate();
    throw error;
  });

  return {
    memoryMiB,
    write: (data) => worker.postMessage({ type: 'input', data }),
    resize: (cols, rows) => worker.postMessage({ type: 'resize', cols, rows }),
    putFile: (name, bytes) => {
      // FIFO: the file lands before the keystrokes typed after the drop.
      worker.postMessage({ type: 'file', name, bytes }, [bytes.buffer]);
      return `${HOST_DIR}/${name}`;
    },
    stats: () => stats,
    sync: () => request(worker, 'sync'),
    shutdown: async () => {
      await request(worker, 'shutdown').catch(() => {});
      worker.terminate();
    },
    wipe: async () => {
      await request(worker, 'wipe').catch(() => {});
      worker.terminate();
      location.reload();
    },
  };
}

let nextRequest = 0;

function request(worker: Worker, type: 'sync' | 'shutdown' | 'wipe'): Promise<void> {
  const id = ++nextRequest;
  return new Promise((resolve) => {
    const done = (event: MessageEvent<WorkerMessage>) => {
      if (event.data.type !== 'done' || event.data.id !== id) return;
      worker.removeEventListener('message', done);
      resolve();
    };
    worker.addEventListener('message', done);
    worker.postMessage({ type, id });
  });
}