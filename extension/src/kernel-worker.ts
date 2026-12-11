/**
 * The guest's thread: boots the kernel from the image bundled with the
 * extension. `chrome-extension://` answers Range requests with a 200, which
 * unkernel's lazy image disk rejects, so the image is read whole into a
 * read-only block device instead. Inline (rather than unkernel's own kernel
 * worker) because MV3 refuses `blob:` in the page CSP; the manifest's
 * COOP/COEP make this worker cross-origin isolated, so SMP still works.
 */
import { F_RO, type BlockDevice } from 'unkernel/web';
import type { BootSettings } from '../../src/vm/settings';
import { bootGuest, type Guest } from '../../src/vm/session';
import { installHostBridge, type HostBridge } from './mcp/host-fs';

type MainMessage =
  | { type: 'boot'; size: { cols: number; rows: number }; boot: BootSettings; distroUrl: string }
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'file'; name: string; bytes: Uint8Array }
  | { type: 'sync'; id: number }
  | { type: 'shutdown'; id: number }
  | { type: 'wipe'; id: number }
  /** One JSON-RPC reply for `/mnt/host/mcp/res`, from the offscreen document. */
  | { type: 'mcp.reply'; line: string };

const post = (message: unknown): void =>
  (globalThis as unknown as { postMessage(message: unknown): void }).postMessage(message);

/** The whole distro image, served from memory. */
class ImageDisk implements BlockDevice {
  readonly size: number;
  readonly readOnly = true;
  readonly flags = F_RO;

  constructor(private readonly bytes: Uint8Array) {
    if (bytes.length === 0 || bytes.length % 512 !== 0) {
      throw new Error(`the distro image is not a whole number of blocks (${bytes.length} bytes)`);
    }
    this.size = bytes.length;
  }

  read(off: number, views: Uint8Array[]): void {
    let at = off;
    for (const view of views) {
      view.set(this.bytes.subarray(at, at + view.length));
      at += view.length;
    }
  }

  write(): never {
    throw new Error('the distro image is read-only');
  }
}

let guest: Guest | null = null;
let bridge: HostBridge | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;

globalThis.addEventListener('message', async (event: MessageEvent<MainMessage>) => {
  const data = event.data;

  if (data.type === 'boot') {
    try {
      const response = await fetch(data.distroUrl);
      if (!response.ok) throw new Error(`${data.distroUrl}: HTTP ${response.status}`);
      const image = new Uint8Array(await response.arrayBuffer());
      guest = await bootGuest(
        {
          output: (chunk) => post({ type: 'output', chunk }),
          exit: (reason) => post({ type: 'exit', reason }),
          console: () => {},
        },
        data.size,
        data.boot,
        {
          worker: false,
          distro: new ImageDisk(image),
          reload: () => {},
          // MCP over files: the guest writes `mcp/req`, the offscreen document's
          // server answers, and this thread appends to `mcp/res`.
          watchHost: (host) => {
            bridge = installHostBridge(host, post);
          },
        },
      );
      post({ type: 'ready', memoryMiB: guest.memoryMiB });
      statsTimer = setInterval(() => {
        const stats = guest?.stats();
        if (stats) post({ type: 'stats', stats });
      }, 1500);
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (data.type === 'mcp.reply') {
    bridge?.reply(data.line);
    return;
  }

  if (!guest) return;

  switch (data.type) {
    case 'input':
      guest.write(data.data);
      break;
    case 'resize':
      guest.resize(data.cols, data.rows);
      break;
    case 'file':
      guest.putFile(data.name, data.bytes);
      break;
    case 'sync':
      await guest.sync();
      post({ type: 'done', id: data.id });
      break;
    case 'shutdown':
      await guest.shutdown();
      stop();
      post({ type: 'done', id: data.id });
      (globalThis as unknown as { close(): void }).close();
      break;
    case 'wipe':
      await guest.wipe();
      stop();
      post({ type: 'done', id: data.id });
      break;
  }
});

function stop(): void {
  guest = null;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
}