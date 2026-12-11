/** `http://host/wisp/` → `ws://host/wisp/`: an endpoint written as its web URL. */
export function wispUrl(server: string): string {
  return server.replace(/^http(s?):\/\//i, 'ws$1://');
}

/** Wisp endpoints the guest's network goes through (comma-separated in the env). */
export const WISP_SERVERS: string[] = (import.meta.env.VITE_WISP_URL ?? 'wss://wisp.ttysvc.cc')
  .split(',')
  .map((server) => wispUrl(server.trim()))
  .filter(Boolean);

/**
 * Resolvers the guest asks over the network instead of the stack's own (which
 * answers every name with a placeholder in 198.18.0.0/15): Wisp carries the
 * query as a UDP stream. Empty keeps the placeholders. IPv4 only.
 */
export const DNS_SERVERS: string[] = (import.meta.env.VITE_DNS_SERVERS ?? '1.1.1.1,8.8.8.8')
  .split(',')
  .map((server) => server.trim())
  .filter((server) => /^\d{1,3}(\.\d{1,3}){3}$/.test(server));

/** Alpine image, fetched next to the app by scripts/fetch-distro.mjs. */
export const DISTRO_URL: string =
  import.meta.env.VITE_DISTRO_URL ??
  new URL('distros/alpine.erofs', typeof document === 'undefined' ? location.href : document.baseURI).href;

const params = new URLSearchParams(location.search);

/** `2g`, `512m` or plain MiB → MiB, clamped to something a browser can give. */
export function toMiB(text: string | null | undefined): number | null {
  if (!text) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([gm])?\s*$/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  const mib = match[2]?.toLowerCase() === 'g' ? value * 1024 : value;
  return Math.round(Math.min(8192, Math.max(128, mib)));
}

/** unkernel's MAX_CPUS; more than this boots on the limit. */
export const MAX_CPUS = 16;

/** Guest CPUs: ?cpus=8, else VITE_CPUS, else 4. */
export const CPUS: number = Math.min(
  MAX_CPUS,
  Math.max(1, Math.trunc(Number(params.get('cpus') ?? import.meta.env.VITE_CPUS ?? 4)) || 1),
);

/** Guest memory: ?mem=2g (or 512m, or plain MiB), else VITE_MEMORY_MIB, else 128 MiB. */
export const MEMORY_MIB: number =
  toMiB(params.get('mem') ?? import.meta.env.VITE_MEMORY_MIB) ?? 128;

/** Name of the persisted data disk (IndexedDB). */
export const DATA_DISK = 'almosterm';

/** Guest path of the host directory (drag & drop lands here). */
export const HOST_DIR = '/mnt/host';
