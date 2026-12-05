import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InstanceStats } from 'unkernel/web';
import { Terminal, type TerminalApi } from './components/Terminal';
import { BootScreen } from './components/BootScreen';
import { StatusBar, type GuestState } from './components/StatusBar';
import { bootGuest, type Guest } from './vm/session';
import { LocalInput } from './vm/localCommands';
import './styles/terminal.css';

const App: React.FC = () => {
  const [terminal, setTerminal] = useState<TerminalApi | null>(null);
  const [state, setState] = useState<GuestState>('booting');
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stats, setStats] = useState<InstanceStats | null>(null);
  const [memoryMiB, setMemoryMiB] = useState<number | null>(null);

  const guestRef = useRef<Guest | null>(null);
  /** Keystrokes typed before the shell is up, delivered as soon as it is. */
  const typedEarly = useRef('');
  const sizeRef = useRef({ cols: 80, rows: 24 });
  const noticeTimer = useRef<number | undefined>(undefined);

  // Boot once the terminal exists: the shell's pty is created with its size.
  useEffect(() => {
    if (!terminal) return;
    let cancelled = false;

    bootGuest(
      {
        output: (chunk) => terminal.write(chunk),
        exit: (reason) => {
          setMessage(reason);
          setState('off');
        },
        console: () => {},
      },
      sizeRef.current,
    )
      .then((guest) => {
        if (cancelled) {
          void guest.shutdown();
          return;
        }
        guestRef.current = guest;
        setMemoryMiB(guest.memoryMiB);
        // The boot probe leaves blank prompts behind the boot screen.
        terminal.clear();
        if (typedEarly.current) {
          guest.write(typedEarly.current);
          typedEarly.current = '';
        }
        setState('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setMessage(error instanceof Error ? error.message : String(error));
        setState('error');
      });

    return () => {
      cancelled = true;
      const guest = guestRef.current;
      guestRef.current = null;
      if (guest) void guest.shutdown();
    };
  }, [terminal]);

  // Uptime and disk counters
  useEffect(() => {
    if (state !== 'ready') return;
    const tick = () => setStats(guestRef.current?.stats() ?? null);
    tick();
    const id = window.setInterval(tick, 2000);
    return () => window.clearInterval(id);
  }, [state]);

  // Best-effort flush of the guest's disks when the tab goes away.
  useEffect(() => {
    const flush = () => void guestRef.current?.sync();
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

  const notify = useCallback((text: string) => {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 6000);
  }, []);

  const handleReboot = useCallback(() => {
    const guest = guestRef.current;
    if (!guest) {
      location.reload();
      return;
    }
    setState('booting');
    void guest.shutdown().then(() => location.reload());
  }, []);

  const handleWipe = useCallback(() => {
    const guest = guestRef.current;
    if (!guest) return;
    if (!confirm('Reset the guest disk? Everything inside the Linux environment is erased.')) return;
    setState('booting');
    void guest.wipe();
  }, []);

  // Lines like `#reload` are handled here and never reach the guest.
  const localInput = useMemo(
    () =>
      terminal
        ? new LocalInput({
            echo: (text) => terminal.write(text),
            screen: () => terminal.readScreen(),
            reload: handleReboot,
            notify,
          })
        : null,
    [terminal, handleReboot, notify],
  );

  const handleDropFile = useCallback(
    async (file: File) => {
      const guest = guestRef.current;
      if (!guest) return;
      const path = guest.putFile(file.name, new Uint8Array(await file.arrayBuffer()));
      notify(`dropped ${file.name} → ${path}`);
    },
    [notify],
  );

  return (
    <div className="app-container" data-guest={state}>
      <div className="terminal-wrapper">
        <Terminal
          onInput={(data) => {
            const guest = guestRef.current;
            if (!guest || !localInput) {
              typedEarly.current += data;
              return;
            }
            const forwarded = localInput.handle(data);
            if (forwarded) guest.write(forwarded);
          }}
          onResize={(cols, rows) => {
            sizeRef.current = { cols, rows };
            guestRef.current?.resize(cols, rows);
          }}
          onReady={setTerminal}
          onDropFile={handleDropFile}
        />
        <BootScreen state={state} message={message} onReboot={handleReboot} />
      </div>
      <StatusBar
        state={state}
        stats={stats}
        memoryMiB={memoryMiB}
        notice={notice}
        onReboot={handleReboot}
        onWipe={handleWipe}
      />
    </div>
  );
};

export default App;
