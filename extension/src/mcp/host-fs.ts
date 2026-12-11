/**
 * MCP over `/mnt/host`: the guest appends one JSON-RPC line to `mcp/req`, the
 * host appends the reply to `mcp/res`. Two plain files, so a shell loop of
 * `printf >> req` and `grep res` is the whole client — no socket, no port, and
 * it works in a guest whose only network is a Wisp proxy.
 *
 * The bridge runs in the kernel worker (the thread that owns the file system it
 * watches) and talks to the offscreen document's MCP server over `postMessage`.
 *
 * `res` is written as a *computed* file (a function, which `MemoryFs` evaluates
 * on every open) because the guest caches what it reads: a reply file it read
 * while empty stays empty to it forever otherwise. A computed file is never
 * cached, so `cat` sees the bytes that exist now.
 */
import type { MemoryFs } from 'unkernel/web';
import { CONFIG, SHIM, SKILL } from './shim';

const DIR = '/mcp';
const REQUEST = `${DIR}/req`;
const REPLY = `${DIR}/res`;
/** The stdio server and its config, published for an agent inside the guest. */
const SHIM_PATH = `${DIR}/mcp-hostfs`;
const CONFIG_PATH = `${DIR}/mcp.json`;
/** The agent-facing instructions, published from `skills/almosterm/SKILL.md`. */
const SKILL_PATH = `${DIR}/SKILL.md`;

/** How much of the reply file is kept: a long session must not grow forever. */
const REPLY_LIMIT = 64 * 1024;

/**
 * How often `req` is read. A change event cannot be trusted on its own (it can
 * arrive before the bytes are readable), and one in-memory read every so often
 * covers `>` truncation and a rewritten file as well.
 */
const POLL_MS = 200;

export interface HostBridge {
  /** Append one reply line for the guest to read. */
  reply(line: string): void;
}

export function installHostBridge(host: MemoryFs, post: (message: unknown) => void): HostBridge {
  /** How much of `req` has been handed to the server already. */
  let consumed = 0;
  let replies = '';

  host.mkdirp(DIR);
  writeIfMissing(host, REQUEST);
  host.writeFile(SHIM_PATH, SHIM, { mode: 0o755 });
  host.writeFile(CONFIG_PATH, CONFIG, { mode: 0o644 });
  host.writeFile(SKILL_PATH, SKILL, { mode: 0o644 });
  // Replacing it with the same computed content is harmless; a reload of the
  // host must (re)establish the computed-file shape.
  host.writeFile(REPLY, () => replies, { mode: 0o666 });

  const readRequests = (): void => {
    let text: string;
    try {
      text = host.readText(REQUEST);
    } catch {
      return; // gone, or replaced by something that is not a file
    }
    // `> req` truncates: start over rather than wait for it to grow back.
    if (text.length < consumed) consumed = 0;
    if (text.length === consumed) return;

    const fresh = text.slice(consumed);
    const lines = fresh.split('\n');
    // Anything after the last newline is a line still being written.
    consumed = text.length - (lines[lines.length - 1] ?? '').length;
    for (const line of lines.slice(0, -1)) {
      const trimmed = line.trim();
      if (trimmed) post({ type: 'mcp.request', line: trimmed });
    }
  };

  setInterval(readRequests, POLL_MS);

  return {
    reply(line) {
      replies += `${line}\n`;
      if (replies.length > REPLY_LIMIT) replies = replies.slice(replies.length - REPLY_LIMIT);
    },
  };
}

function writeIfMissing(host: MemoryFs, path: string): void {
  try {
    host.readText(path);
  } catch {
    host.writeFile(path, '', { mode: 0o666 });
  }
}