/**
 * Boot settings typed in the page with `#config`: the Wisp servers the guest's
 * network races, its CPUs and its memory. Empty means "the build's default",
 * so a page that never sets them boots exactly as before.
 *
 * They are read when the guest boots, so a change takes effect on `#reload`.
 */
import { CPUS, MAX_CPUS, MEMORY_MIB, WISP_SERVERS, toMiB, wispUrl } from './config';

export interface VmSettings {
  /** Comma-separated Wisp endpoints; empty keeps `VITE_WISP_URL`. */
  wisp: string;
  /** Guest CPUs as text; empty keeps `VITE_CPUS` / `?cpus=`. */
  cpus: string;
  /** Guest memory in MiB as text; empty keeps `VITE_MEMORY_MIB` / `?mem=`. */
  mem: string;
}

/** What the guest boots with, defaults resolved. */
export interface BootSettings {
  servers: string[];
  cpus: number;
  memoryMiB: number;
}

/** The names `#config` accepts for the machine, in the order it prints them. */
export const VM_FIELDS = ['wisp', 'cpus', 'mem'] as const;
export type VmField = (typeof VM_FIELDS)[number];

const STORAGE_KEY = 'almosterm.vm';

const EMPTY: VmSettings = { wisp: '', cpus: '', mem: '' };

export function loadVmSettings(): VmSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<VmSettings>;
      return {
        wisp: saved.wisp ?? EMPTY.wisp,
        cpus: saved.cpus ?? EMPTY.cpus,
        mem: saved.mem ?? EMPTY.mem,
      };
    }
  } catch {
    // unreadable entry: boot with the build's defaults
  }
  return { ...EMPTY };
}

export function saveVmSettings(settings: VmSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // private mode with storage disabled: the session still works
  }
}

/** `wss://a,wss://b` → the array unkernel races; unset falls back to the build. */
export function resolveBoot(settings: VmSettings): BootSettings {
  return {
    servers: settings.wisp ? splitServers(settings.wisp) : WISP_SERVERS,
    cpus: settings.cpus ? Number(settings.cpus) : CPUS,
    memoryMiB: settings.mem ? Number(settings.mem) : MEMORY_MIB,
  };
}

/** A field as `#config` prints it: the effective value, marked when it is the default. */
export function describeVmField(field: VmField, settings: VmSettings): string {
  switch (field) {
    case 'wisp':
      return settings.wisp || `${WISP_SERVERS.join(',')} (default)`;
    case 'cpus':
      return settings.cpus || `${CPUS} (default)`;
    case 'mem':
      return settings.mem ? `${settings.mem} MiB` : `${MEMORY_MIB} MiB (default)`;
  }
}

/**
 * Set one field from `#config`; `default` clears it so the build's value comes
 * back. Values are stored normalised, so what `#config` prints is what boots.
 * Returns null when the value is not accepted.
 */
export function applyVmField(settings: VmSettings, field: VmField, raw: string): VmSettings | null {
  const text = raw.trim();
  const cleared = text === '' || text.toLowerCase() === 'default';

  switch (field) {
    case 'wisp': {
      if (cleared) return { ...settings, wisp: '' };
      const servers = splitServers(text).map(wispUrl);
      const usable = servers.length > 0 && servers.every((server) => /^wss?:\/\//i.test(server));
      return usable ? { ...settings, wisp: servers.join(',') } : null;
    }
    case 'cpus': {
      if (cleared) return { ...settings, cpus: '' };
      const cpus = Number(text);
      const usable = Number.isInteger(cpus) && cpus >= 1 && cpus <= MAX_CPUS;
      return usable ? { ...settings, cpus: String(cpus) } : null;
    }
    case 'mem': {
      if (cleared) return { ...settings, mem: '' };
      const mib = toMiB(text);
      return mib === null ? null : { ...settings, mem: String(mib) };
    }
  }
}

/** What a rejected value for `field` should say. */
export const VM_FIELD_RULE: Record<VmField, string> = {
  wisp: `takes ws://, wss://, http:// or https:// URLs, comma-separated (default restores ${WISP_SERVERS.join(',')})`,
  cpus: `takes 1 to ${MAX_CPUS} (default restores ${CPUS})`,
  mem: `takes 128m to 8g, or MiB (default restores ${MEMORY_MIB} MiB)`,
};

function splitServers(text: string): string[] {
  return text
    .split(',')
    .map((server) => server.trim())
    .filter(Boolean);
}
