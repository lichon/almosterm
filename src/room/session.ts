/**
 * The Supabase Realtime receiver: joins one broadcast channel and turns its
 * `ChannelMessage` frames into plain text for the page.
 *
 * The frame shape is the one bark-android and the desktop client share
 * (`{id, type, content, timestamp, sender}`); `content` is either the message
 * text or a full Bark payload with `aps.alert`.
 */
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import { channelId, hostOf, isRoomActive, type RoomSettings } from './settings';

export type RoomState =
  | { status: 'off' }
  | { status: 'connecting'; host: string; room: string }
  | { status: 'connected'; host: string; room: string }
  | { status: 'error'; host: string; room: string; detail: string };

export interface RoomMessage {
  room: string;
  /** Stable id, used to drop a frame the SDK delivers twice. */
  id: string;
  /** Who sent it, when the frame names a sender. */
  sender: string;
  /** The title line: the payload's title, else the sender; empty when neither is given. */
  title: string;
  /** The message body. */
  text: string;
}

export interface RoomHandlers {
  onState(state: RoomState): void;
  onMessage(message: RoomMessage): void;
}

/**
 * The room as a view holds it. Who owns the subscription is the host's
 * business: a page joins it itself, the extension's guest host keeps it joined
 * after the view that asked for it is gone.
 */
export interface RoomOwner {
  /** Join, switch or leave the room to match `settings`; safe to call repeatedly. */
  sync(settings: RoomSettings): void;
  /** Broadcast one line; rejects when the room is not connected. */
  send(text: string): Promise<void>;
  /** This view is going away: stop listening. The room is not left. */
  release(): void;
}

/** The fields that decide the channel: toggling `tts` or `toast` is no rejoin. */
export const connectionKey = (settings: RoomSettings): string =>
  `${settings.url}\n${settings.key}\n${settings.room}`;

/** Every event name the companion clients broadcast into the room. */
const BROADCAST_EVENTS = ['message', 'event', 'broadcast'] as const;

/** A channel that reported CLOSED is rebuilt: the SDK only rejoins errored ones. */
const REBUILD_CLOSED_MS = 3000;

const SEEN_LIMIT = 100;

/** What other room members see as this page's name. */
export const SENDER = 'almosterm';

export class RoomSession {
  private client: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;
  private readonly seen = new Set<string>();
  private rebuildTimer: number | undefined;
  private stopped = true;
  private connected = false;

  constructor(
    private readonly settings: RoomSettings,
    private readonly handlers: RoomHandlers,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.join();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    window.clearTimeout(this.rebuildTimer);
    this.leave();
  }

  /** Broadcast one line into the room; rejects when the room is not joined. */
  async send(text: string): Promise<void> {
    const channel = this.channel;
    if (!channel || !this.connected || this.stopped) throw new Error('the room is not connected');

    const result = await channel.send({
      type: 'broadcast',
      event: 'message',
      payload: {
        id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        type: 'message',
        content: text,
        timestamp: new Date().toISOString(),
        sender: SENDER,
      },
    });
    if (result !== 'ok') throw new Error(`realtime send: ${result}`);
  }

  private join(): void {
    const { url, key, room } = this.settings;
    if (!url || !key || !room) {
      this.handlers.onState({ status: 'off' });
      return;
    }

    const host = hostOf(url);
    this.connected = false;
    this.handlers.onState({ status: 'connecting', host, room });

    const client = createClient(url, key, {
      // Protocol 1.0.0 speaks JSON text frames; the SDK's default 2.0.0 wraps a
      // broadcast in a binary envelope, which the bark clients on the other side
      // of the room do not read.
      realtime: { vsn: '1.0.0' },
      // A public channel only needs the anon key: no auth session to restore,
      // refresh or pick up from the URL.
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const channel = client.channel(channelId(room));
    this.client = client;
    this.channel = channel;

    for (const event of BROADCAST_EVENTS) {
      channel.on('broadcast', { event }, ({ payload }) => this.receive(payload));
    }
    channel.subscribe((status, error) => this.onStatus(channel, status, error));
  }

  private onStatus(channel: RealtimeChannel, status: string, error?: Error): void {
    // Late callbacks from a channel we already left must not touch the new one.
    if (this.stopped || channel !== this.channel) return;

    const { url, room } = this.settings;
    if (status === 'SUBSCRIBED') {
      this.connected = true;
      this.handlers.onState({ status: 'connected', host: hostOf(url), room });
      return;
    }

    // The SDK retries the socket and rejoins an errored channel on its own; the
    // UI only reports what it sees.
    this.connected = false;
    const detail = error?.message ?? status.toLowerCase().replace(/_/g, ' ');
    this.handlers.onState({ status: 'error', host: hostOf(url), room, detail });

    if (status === 'CLOSED') {
      window.clearTimeout(this.rebuildTimer);
      this.rebuildTimer = window.setTimeout(() => {
        this.leave();
        this.join();
      }, REBUILD_CLOSED_MS);
    }
  }

  private receive(payload: unknown): void {
    if (this.stopped) return;
    const message = readRoomMessage(payload, this.settings.room);
    if (!message || this.seen.has(message.id)) return;

    this.seen.add(message.id);
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.handlers.onMessage(message);
  }

  private leave(): void {
    const client = this.client;
    this.client = null;
    this.channel = null;
    this.connected = false;
    if (client) void client.removeAllChannels().catch(() => {});
  }
}

/** A frame as the room carries it, or null when there is nothing to show. */
export function readRoomMessage(payload: unknown, room: string): RoomMessage | null {
  if (!isRecord(payload)) return null;
  // `command` frames belong to the sender-side protocol, not to the feed.
  if (text(payload.type).toLowerCase() === 'command') return null;

  const content = readContent(payload.content);
  if (!content) return null;

  const sender = text(payload.sender);
  return {
    room,
    id: text(payload.id) || JSON.stringify(payload.content),
    sender,
    title: content.title || sender,
    text: content.text,
  };
}

function readContent(value: unknown): { title: string; text: string } | null {
  if (typeof value === 'string') {
    const body = value.trim();
    return body ? { title: '', text: body } : null;
  }
  if (!isRecord(value)) return null;
  if ('delete' in value) return null; // a recall: there is nothing to show

  // A full Bark payload nests title/body under `aps.alert`; a plain one puts
  // them at the top level.
  const alert = isRecord(value.aps) && isRecord(value.aps.alert) ? value.aps.alert : {};
  const title = text(alert.title) || text(value.title);
  const body =
    text(alert.body) || text(value.body) || text(value.message) || text(alert.subtitle) || title;
  if (body) return { title, text: body };

  return {
    title: '',
    text: 'ciphertext' in value ? 'encrypted message' : JSON.stringify(value),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** One line for `#config` describing where the room stands. */
export function describeRoom(state: RoomState, settings: RoomSettings): string {
  switch (state.status) {
    case 'off':
      return settings.room
        ? `off — set supabase-url and supabase-key to join ${channelId(settings.room)}`
        : 'off — set supabase-room to join one';
    case 'connecting':
      return `connecting to ${state.host} · ${channelId(state.room)}`;
    case 'connected':
      return `connected to ${state.host} · ${channelId(state.room)}`;
    case 'error':
      return `${state.detail} · retrying ${state.host} · ${channelId(state.room)}`;
  }
}
