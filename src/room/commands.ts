/**
 * Room messages that are shell commands: text starting with `#` is typed into
 * the guest and run, so a phone (or any other member of the room) can drive the
 * terminal in the VM. Text without the `#` is only shown in the toast.
 */
import { SENDER, type RoomMessage } from './session';

/**
 * The shell line a room message carries, or null when it is just a message.
 * Only the first line of a frame is used.
 */
export function roomCommand(message: RoomMessage): string | null {
  // A page names itself in every frame it sends; running those would let a
  // broadcast of ours come back and type itself into the guest again.
  if (message.sender === SENDER) return null;
  const line = message.text.split(/\r?\n/, 1)[0].trim();
  if (!line.startsWith('#')) return null;
  const command = line.slice(1).trim();
  return command || null;
}

/**
 * Type a room message into the guest as a command; returns true when the frame
 * was one. The prompt line is killed (Ctrl+U) first, so the command runs as it
 * was sent instead of being appended to something half-typed at the prompt.
 */
export function runRoomCommand(message: RoomMessage, write: (data: string) => void): boolean {
  const line = roomCommand(message);
  if (!line) return false;
  write(`\x15${line}\r`);
  return true;
}
