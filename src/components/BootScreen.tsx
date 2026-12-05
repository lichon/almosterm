import React from 'react';
import type { GuestState } from './StatusBar';

interface BootScreenProps {
  state: GuestState;
  message: string | null;
  onReboot: () => void;
}

/** Covers the terminal until the guest's shell is up (and after it stops). */
export const BootScreen: React.FC<BootScreenProps> = ({ state, message, onReboot }) => {
  if (state === 'ready') return null;

  return (
    <div className="boot-screen">
      <div className={`boot-card${state === 'error' ? ' boot-card--error' : ''}`}>
        {state === 'booting' && (
          <>
            <div className="boot-spinner" />
            <h1>Booting Linux</h1>
            <p>Linux 7 · aarch64 · WebAssembly</p>
          </>
        )}
        {state === 'off' && (
          <>
            <h1>Guest powered off</h1>
            <p>{message ?? 'The shell exited.'}</p>
            <button className="boot-btn" onClick={onReboot}>
              Boot again
            </button>
          </>
        )}
        {state === 'error' && (
          <>
            <h1>Boot failed</h1>
            <pre className="boot-error">{message ?? 'Unknown error'}</pre>
            <button className="boot-btn" onClick={onReboot}>
              Retry
            </button>
          </>
        )}
      </div>
    </div>
  );
};
