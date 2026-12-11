import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InstanceStats } from 'unkernel/web';
import { Terminal, type TerminalApi } from './components/Terminal';
import { BootScreen } from './components/BootScreen';
import { StatusBar, type GuestState } from './components/StatusBar';
import { RoomToast } from './components/RoomToast';
import { bootGuest, ownAgent, ownRoom, type Guest } from './vm/session';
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
import { describeRoom, type RoomMessage, type RoomOwner, type RoomState } from './room/session';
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
  /** The room, for `#c`; whoever hosts it, the owner is what sends. */
  const roomOwner = useRef<RoomOwner | null>(null);
  /** Read by the room handler, which is not rebuilt when the toast is toggled. */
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
        // An attached view (the extension's side panel) replays its screen.
        guest.restore?.();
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
      // A host that outlives the view detaches; a page's guest stops.
      if (guest?.detach) guest.detach();
      else if (guest) void guest.shutdown();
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

  // The room: an owner that decides where it lives. In the extension the guest
  // host keeps it joined — and speaks for it — after this view is gone, so
  // `release` only drops this view's listener.
  useEffect(() => {
    const owner = ownRoom(
      {
        onState: setRoomState,
        onMessage: (message) => {
          if (toastRef.current) setRoomMessage(message);
        },
      },
      (data) => guestRef.current?.write(data),
    );
    roomOwner.current = owner;
    return () => {
      roomOwner.current = null;
      owner.release();
    };
  }, []);

  // A settings change joins, switches or leaves the room. `sync` compares the
  // connection fields itself, so toggling `tts` or `toast` never rejoins.
  useEffect(() => {
    if (!isRoomActive(room)) setRoomState({ status: 'off' });
    roomOwner.current?.sync(room);
  }, [room]);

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
  // The browser tools (an extension's offscreen host); null on the web, where
  // `#mcp` explains that instead of failing.
  const agent = useMemo(() => ownAgent(), []);

  const localContext = useRef<LocalCommandContext | null>(null);
  localContext.current = terminal
    ? {
        echo: (text) => terminal.write(text),
        screen: () => terminal.readScreen(),
        reload: handleReboot,
        reset: handleWipe,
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
        mcp: agent,
        channel: {
          send: async (text) => {
            const owner = roomOwner.current;
            if (!owner || !isRoomActive(room)) return 'no room joined — #config supabase-room <name>';
            try {
              await owner.send(text);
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
      />
    </div>
  );
};

export default App;

/** A `#config` name that belongs to the machine rather than to the room. */
function isVmField(name: string): name is VmField {
  return (VM_FIELDS as readonly string[]).includes(name);
}
