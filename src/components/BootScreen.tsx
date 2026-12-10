import React, { useEffect, useState } from 'react';
import type { GuestState } from './StatusBar';

interface BootScreenProps {
  state: GuestState;
  message: string | null;
  onReboot: () => void;
}

/** Covers the terminal until the guest's shell is up (and after it stops). */
export const BootScreen: React.FC<BootScreenProps> = ({ state, message, onReboot }) => {
  const booting = state === 'booting';
  const [showBooting, setShowBooting] = useState(false);

  useEffect(() => {
    if (!booting) {
      setShowBooting(false);
      return;
    }
    // A live session reattaches in a few milliseconds: showing the boot card
    // then would flash a spinner on every side-panel open. Only a cold boot
    // gets the card (and its animation).
    const id = window.setTimeout(() => setShowBooting(true), 400);
    return () => window.clearTimeout(id);
  }, [booting]);

  if (state === 'ready') return null;
  if (booting && !showBooting) return null;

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