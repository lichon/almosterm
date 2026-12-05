import React from 'react';
import type { InstanceStats } from 'unkernel/web';
import type { RoomState } from '../room/session';

export type GuestState = 'booting' | 'ready' | 'off' | 'error';

interface StatusBarProps {
  state: GuestState;
  stats: InstanceStats | null;
  memoryMiB: number | null;
  notice: string | null;
  /** The Supabase Realtime room, when one is configured. */
  room: RoomState;
  roomName: string;
  onReboot: () => void;
  onWipe: () => void;
}

const STATE_LABEL: Record<GuestState, string> = {
  booting: 'booting',
  ready: 'running',
  off: 'powered off',
  error: 'failed',
};

/** The room's dot reuses the guest dots: green joined, amber joining, red failed. */
const ROOM_DOT: Record<RoomState['status'], string> = {
  off: 'off',
  connecting: 'booting',
  connected: 'ready',
  error: 'error',
};

const ROOM_LABEL: Record<RoomState['status'], string> = {
  off: 'off',
  connecting: 'connecting',
  connected: 'connected',
  error: 'error',
};

function formatUptime(ms: number): string {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const formatMemory = (mib: number): string =>
  mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 1)} GiB` : `${mib} MiB`;

export const StatusBar: React.FC<StatusBarProps> = ({
  state,
  stats,
  memoryMiB,
  notice,
  room,
  roomName,
  onReboot,
  onWipe,
}) => (
  <div className="status-bar">
    <div className="status-bar__item">
      <span className={`status-bar__dot status-bar__dot--${state}`} />
      <span className="status-bar__label">guest:</span>
      <span className="status-bar__value">alpine</span>
    </div>
    <div className="status-bar__item">
      <span className="status-bar__label">state:</span>
      <span className="status-bar__value">{STATE_LABEL[state]}</span>
    </div>
    {stats && state === 'ready' && (
      <>
        <div className="status-bar__item">
          <span className="status-bar__label">cpus:</span>
          <span className="status-bar__value">{stats.cpus}</span>
        </div>
        {memoryMiB !== null && (
          <div className="status-bar__item">
            <span className="status-bar__label">mem:</span>
            <span className="status-bar__value">{formatMemory(memoryMiB)}</span>
          </div>
        )}
        <div className="status-bar__item">
          <span className="status-bar__label">up:</span>
          <span className="status-bar__value">{formatUptime(stats.uptimeMs)}</span>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">disk writes:</span>
          <span className="status-bar__value">{formatBytes(stats.block.bytesWritten)}</span>
        </div>
      </>
    )}
    <div className="status-bar__spacer" />
    {(roomName || room.status !== 'off') && (
      <div className="status-bar__item" title={room.status === 'error' ? room.detail : undefined}>
        <span className={`status-bar__dot status-bar__dot--${ROOM_DOT[room.status]}`} />
        <span className="status-bar__label">room:</span>
        <span className="status-bar__value">
          {roomName || '(unnamed)'}
          {room.status !== 'connected' && ` (${ROOM_LABEL[room.status]})`}
        </span>
      </div>
    )}
    {notice && <span className="status-bar__value status-bar__value--notice">{notice}</span>}
    <button className="status-bar__btn" onClick={onReboot}>
      Reboot
    </button>
    <button className="status-bar__btn status-bar__btn--danger" onClick={onWipe}>
      Reset disk
    </button>
  </div>
);
