import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InstanceStats } from 'unkernel/web';
import { Terminal, type TerminalApi } from './components/Terminal';
import { BootScreen } from './components/BootScreen';
import { StatusBar, type GuestState } from './components/StatusBar';
import { RoomToast } from './components/RoomToast';
import { bootGuest, type Guest } from './vm/session';
import { LocalInput, type LocalCommandContext, type LocalConfig } from './vm/localCommands';
import {
  ROOM_FIELDS,
  applyRoomField,
  channelId,
  describeRoomField,
  isRoomActive,
  loadRoomSettings,
  saveRoomSettings,
  type RoomField,
  type RoomSettings,
} from './room/settings';
import { RoomSession, describeRoom, type RoomMessage, type RoomState } from './room/session';
import { runRoomCommand } from './room/commands';
import {
  VM_FIELDS,
  VM_FIELD_RULE,
  applyVmField,
  describeVmField,
  loadVmSettings,
  resolveBoot,
  saveVmSettings,
  type VmField,
  type VmSettings,
} from './vm/settings';
import { speak } from './speech';
import './styles/terminal.css';

const App: React.FC = () => {
  const [terminal, setTerminal] = useState<TerminalApi | null>(null);
  const [state, setState] = useState<GuestState>('booting');
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stats, setStats] = useState<InstanceStats | null>(null);
  const [memoryMiB, setMemoryMiB] = useState<number | null>(null);
  const [room, setRoom] = useState<RoomSettings>(loadRoomSettings);
  /** Boot settings from `#config`; read once, when the guest boots. */
  const [vm, setVm] = useState<VmSettings>(loadVmSettings);
  const [roomState, setRoomState] = useState<RoomState>({ status: 'off' });
  const [roomMessage, setRoomMessage] = useState<RoomMessage | null>(null);

  const guestRef = useRef<Guest | null>(null);
  /** The joined room, for `#c`. */
  const roomSession = useRef<RoomSession | null>(null);
  /** Read by the room handler, which must not be rebuilt when speech is toggled. */
  const ttsRef = useRef(room.tts);
  ttsRef.current = room.tts;
  /** Same, for the speech rate. */
  const ttsSpeedRef = useRef(room.ttsSpeed);
  ttsSpeedRef.current = room.ttsSpeed;
  /** Same, for the toast switch. */
  const toastRef = useRef(room.toast);
  toastRef.current = room.toast;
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
      resolveBoot(vm),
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

  // The Supabase Realtime room: joined while url, key and room are all set.
  useEffect(() => {
    if (!isRoomActive(room)) {
      setRoomState({ status: 'off' });
      return;
    }
    const session = new RoomSession(room, {
      onState: setRoomState,
      onMessage: (message) => {
        if (toastRef.current) setRoomMessage(message);
        // The title is the sender or a bark headline: the body is what to hear.
        if (ttsRef.current) speak(message.text, ttsSpeedRef.current);
        // A `#` line from another member is typed into the guest and run.
        const guest = guestRef.current;
        if (guest) runRoomCommand(message, (data) => guest.write(data));
      },
    });
    session.start();
    roomSession.current = session;
    return () => {
      roomSession.current = null;
      session.stop();
    };
    // Only the connection fields rejoin; toggling `tts` or `toast` leaves the room joined.
  }, [room.url, room.key, room.room]);

  // A room message stays on screen for a few seconds, or until it is clicked.
  useEffect(() => {
    if (!roomMessage) return;
    const id = window.setTimeout(() => setRoomMessage(null), 8000);
    return () => window.clearTimeout(id);
  }, [roomMessage]);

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

  // Lines like `#reload` are handled here and never reach the guest. The input
  // handler outlives renders (it holds the local line while it is typed), so it
  // reads a context that every render refreshes instead of being recreated.
  const localContext = useRef<LocalCommandContext | null>(null);
  localContext.current = terminal
    ? {
        echo: (text) => terminal.write(text),
        screen: () => terminal.readScreen(),
        reload: handleReboot,
        notify,
        config: {
          names: [...VM_FIELDS, ...ROOM_FIELDS],
          describe: (name) =>
            isVmField(name) ? describeVmField(name, vm) : describeRoomField(name as RoomField, room),
          set: (name, value) => {
            if (isVmField(name)) {
              const next = applyVmField(vm, name, value);
              if (!next) return `${name} ${VM_FIELD_RULE[name]}`;
              saveVmSettings(next);
              setVm(next);
              const changed = next[name] !== vm[name];
              return `${name} = ${describeVmField(name, next)}${changed ? ' · #reload to apply' : ''}`;
            }
            const field = name as RoomField;
            const next = applyRoomField(room, field, value);
            if (!next) return field === 'tts-speed' ? 'tts-speed takes 0.1 to 10' : `${name} takes on or off`;
            saveRoomSettings(next);
            setRoom(next);
            return `${name} = ${describeRoomField(field, next)}`;
          },
          room: () => describeRoom(roomState, room),
        } satisfies LocalConfig,
        ttsSpeed: () => room.ttsSpeed,
        channel: {
          send: async (text) => {
            const session = roomSession.current;
            if (!session) return 'no room joined — #config supabase-room <name>';
            try {
              await session.send(text);
              return `sent · ${channelId(room.room)}`;
            } catch (error) {
              return `send failed: ${error instanceof Error ? error.message : String(error)}`;
            }
          },
        },
      }
    : null;

  const localInput = useMemo(
    () =>
      new LocalInput(() => {
        const context = localContext.current;
        if (!context) throw new Error('local commands need a terminal');
        return context;
      }),
    [],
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
            if (!guest) {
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
        <RoomToast message={roomMessage} onDismiss={() => setRoomMessage(null)} />
        <BootScreen state={state} message={message} onReboot={handleReboot} />
      </div>
      <StatusBar
        state={state}
        stats={stats}
        memoryMiB={memoryMiB}
        notice={notice}
        room={roomState}
        roomName={room.room}
        onReboot={handleReboot}
        onWipe={handleWipe}
      />
    </div>
  );
};

export default App;

/** A `#config` name that belongs to the machine rather than to the room. */
function isVmField(name: string): name is VmField {
  return (VM_FIELDS as readonly string[]).includes(name);
}
