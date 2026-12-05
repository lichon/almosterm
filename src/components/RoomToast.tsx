import React from 'react';
import type { RoomMessage } from '../room/session';

interface RoomToastProps {
  message: RoomMessage | null;
  onDismiss: () => void;
}

/** A room broadcast over the terminal: the shell's own line is never touched. */
export const RoomToast: React.FC<RoomToastProps> = ({ message, onDismiss }) => {
  if (!message) return null;

  return (
    <div
      className="room-toast"
      role="status"
      aria-live="polite"
      title="Click to dismiss"
      onClick={onDismiss}
    >
      <div className="room-toast__head">
        {message.title && <span className="room-toast__title">{message.title}</span>}
        <span className="room-toast__room">{message.room}</span>
      </div>
      <div className="room-toast__text">{message.text}</div>
    </div>
  );
};
