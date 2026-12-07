/**
 * Supabase Realtime room settings: seeded from the build, editable in the page
 * with `#config`, and kept in localStorage so a reload rejoins the same room.
 */

export interface RoomSettings {
  /** Project URL, e.g. `https://abcd.supabase.co` (no trailing slash). */
  url: string;
  /** Project anon/publishable key; it is also the WebSocket's `apikey`. */
  key: string;
  /** Room name; the channel joined is `room:<room>:messages`. */
  room: string;
  /** Speak each arriving message with the browser's speech synthesis. */
  tts: boolean;
  /** Speech rate for `tts`, from 0.1 to 10 (the Web Speech API's range). */
  ttsSpeed: number;
  /** Show each arriving message as a toast over the terminal. */
  toast: boolean;
}

/** The names `#config` accepts, in the order it prints them. */
export const ROOM_FIELDS = [
  'supabase-url',
  'supabase-key',
  'supabase-room',
  'tts',
  'tts-speed',
  'toast',
] as const;
export type RoomField = (typeof ROOM_FIELDS)[number];

const STORAGE_KEY = 'almosterm.room';

const PROPERTY: Record<RoomField, keyof RoomSettings> = {
  'supabase-url': 'url',
  'supabase-key': 'key',
  'supabase-room': 'room',
  tts: 'tts',
  'tts-speed': 'ttsSpeed',
  toast: 'toast',
};

/** `ref.supabase.co` or a pasted channel id both become the values the SDK wants. */
function normalizeUrl(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  return (text.includes('://') ? text : `https://${text}`).replace(/\/+$/, '');
}

function normalizeRoom(raw: string): string {
  const text = raw.trim();
  const channel = /^room:(.+):messages$/.exec(text);
  return (channel ? channel[1] : text).trim();
}

const DEFAULTS: RoomSettings = {
  url: normalizeUrl(import.meta.env.VITE_SUPABASE_URL ?? ''),
  key: (import.meta.env.VITE_SUPABASE_KEY ?? '').trim(),
  room: normalizeRoom(import.meta.env.VITE_SUPABASE_ROOM ?? ''),
  tts: false,
  ttsSpeed: 2,
  toast: true,
};

/** The broadcast channel shared with bark-android and the desktop client. */
export const channelId = (room: string): string => `room:${room}:messages`;

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url || 'supabase';
  }
};

/** Nothing is joined until all three fields are set. */
export const isRoomActive = (settings: RoomSettings): boolean =>
  Boolean(settings.url && settings.key && settings.room);

export function loadRoomSettings(): RoomSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<RoomSettings>;
      return {
        url: saved.url ?? DEFAULTS.url,
        key: saved.key ?? DEFAULTS.key,
        room: saved.room ?? DEFAULTS.room,
        tts: saved.tts ?? DEFAULTS.tts,
        ttsSpeed: saved.ttsSpeed ?? DEFAULTS.ttsSpeed,
        toast: saved.toast ?? DEFAULTS.toast,
      };
    }
  } catch {
    // unreadable entry: fall back to the build-time defaults
  }
  return { ...DEFAULTS };
}

export function saveRoomSettings(settings: RoomSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // private mode with storage disabled: the session still works
  }
}

/** A field as `#config` prints it; the key never appears in full. */
export function describeRoomField(field: RoomField, settings: RoomSettings): string {
  switch (field) {
    case 'tts':
    case 'toast':
      return settings[PROPERTY[field]] ? 'on' : 'off';
    case 'tts-speed':
      return String(settings.ttsSpeed);
    case 'supabase-url':
      return settings.url || '(unset)';
    case 'supabase-key':
      return redactKey(settings.key);
    case 'supabase-room':
      return settings.room || '(unset)';
  }
}

/**
 * Set one field from `#config`. `default` clears it, so the room can be left
 * without losing the other values. Returns null when the value is not accepted
 * (the on/off switches and the speech rate can reject one).
 */
export function applyRoomField(
  settings: RoomSettings,
  field: RoomField,
  raw: string,
): RoomSettings | null {
  const text = raw.trim();
  const cleared = text === '' || text.toLowerCase() === 'default';
  if (field === 'tts' || field === 'toast') {
    if (cleared) return { ...settings, [PROPERTY[field]]: DEFAULTS[PROPERTY[field]] };
    const on = parseSwitch(text);
    return on === null ? null : { ...settings, [PROPERTY[field]]: on };
  }
  if (field === 'tts-speed') {
    if (cleared) return { ...settings, ttsSpeed: DEFAULTS.ttsSpeed };
    const speed = parseSpeed(text);
    return speed === null ? null : { ...settings, ttsSpeed: speed };
  }
  const value = cleared
    ? ''
    : field === 'supabase-url'
      ? normalizeUrl(text)
      : field === 'supabase-room'
        ? normalizeRoom(text)
        : text;
  return { ...settings, [PROPERTY[field]]: value };
}

/** A speech rate within the Web Speech API's 0.1–10 range, or null. */
function parseSpeed(raw: string): number | null {
  const speed = Number(raw);
  if (!Number.isFinite(speed) || speed < 0.1 || speed > 10) return null;
  return speed;
}

/** `on`/`off` and their common spellings, or null for anything else. */
function parseSwitch(raw: string): boolean | null {
  const text = raw.toLowerCase();
  if (text === 'on' || text === 'true' || text === '1') return true;
  if (text === 'off' || text === 'false' || text === '0') return false;
  return null;
}

function redactKey(key: string): string {
  if (!key) return '(unset)';
  if (key.length <= 12) return '*'.repeat(key.length);
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
