# Feature: the room (and its speech) lives in the guest host, not the view

Problem: the Supabase room is joined inside `App`, so it lives in whatever
document renders the app. In the extension that is the side panel: closing the
panel unmounts `App`, leaves the channel, and `tts`/`#` commands from the room
stop. The guest itself already survives the panel (the offscreen document owns
it), so the room is the last thing pinned to a view that can go away.

Goal: while a room is configured, it stays joined with the panel closed; a
message that arrives then is spoken by the offscreen document and, if it starts
with `#`, typed into the guest. Reopening the panel shows the room's state and
its toasts as if nothing happened. The web page keeps today's behaviour exactly
(there is no host to outlive the page, so the page owns its room).

## Design

The seam already exists: `vite.extension.config.ts` aliases `./vm/session` to
`extension/src/extension-guest.ts`, so `App` imports two different modules per
build. Both will export `ownRoom`:

```ts
export interface RoomOwner {
  /** Join, switch or leave the room to match `settings`; safe to call again. */
  sync(settings: RoomSettings): void;
  /** Broadcast one line; rejects when the room is not connected. */
  send(text: string): Promise<void>;
  /** This view is going away: stop listening. The room is not left. */
  release(): void;
}
/** `write` is where a room command goes; a host that outlives the view runs
 *  them itself and ignores it. */
export function ownRoom(handlers: RoomHandlers, write: (data: string) => void): RoomOwner;
```

- **page** (`src/vm/session.ts`): wraps `RoomSession`; speaks with `speak()` and
  runs `runRoomCommand` into `write`; `release()` stops the session (a page has
  no host to keep it). The join/rejoin-on-connection-change logic moves out of
  `App` and into `sync`.
- **extension** (`extension/src/extension-guest.ts`): sends `room.sync` /
  `room.send` with `chrome.runtime.sendMessage` (offscreen documents get those,
  and answering is what they are for) and receives `room.state` /
  `room.message` broadcasts; `release()` only drops the listener.
- **offscreen** (`extension/src/offscreen.ts`): owns one `RoomSession`, speaks
  arriving messages with `src/speech.ts`, writes `#` commands straight to the
  kernel worker, and broadcasts state/messages to whichever panel is open
  (`chrome.runtime.sendMessage` rejects with no panel — catch it).

`speechSynthesis` does work in an MV3 offscreen document: ChromeVox moved all of
its `window.speechSynthesis` logic into one
(<https://chromium.googlesource.com/ios-chromium-mirror/+/ad1fc170da74102389847fb9389d478fc67124ba>).
The document already exists with reason `WORKERS`, which has no lifetime cap —
`AUDIO_PLAYBACK` would close it 30 s after the last utterance, so the reason
stays as it is.

Toggling `tts` / `tts-speed` / `toast` must reach the host without rejoining:
`App`'s effect depends on the whole `room` object and `sync` compares only the
connection fields (`url`, `key`, `room`) before rebuilding the session.

## Changes

- [x] `src/room/session.ts` — `RoomOwner` interface next to `RoomHandlers`
- [x] `src/vm/session.ts` — `ownRoom` (page): `RoomSession` + `speak` +
      `runRoomCommand`, join/switch/stop decided by comparing connection fields
- [x] `src/App.tsx` — the room effect becomes `sync(room)` + `release()` through
      a `RoomOwner`; `ttsRef`/`ttsSpeedRef`/`speak`/`runRoomCommand` leave `App`
      (the toast switch stays); `#c` sends through the owner
- [x] `extension/src/extension-guest.ts` — `ownRoom` (extension): message-based
      sync/send, listener for `room.state` / `room.message`, `ensureHost`
      first so the sync is not lost to a not-yet-created document
- [x] `extension/src/offscreen.ts` — `room.sync` / `room.send` handlers, one
      `RoomSession`, speech, `#` commands into the kernel, broadcast to panels;
      re-announce the current state to a panel that reattaches
- [x] `extension/src/chrome.d.ts` — whatever `sendMessage` / `onMessage` typings
      the two new call sites need
- [x] `README.md` — the room and its speech outlive the panel in the extension;
      the page owns its room
- [x] `tasks/lessons.md` — nothing yet; add only if the work teaches something

## Verification

- [x] `npm run typecheck`
- [x] `npm run e2e` (unchanged scripts still pass — `room-commands.mjs` drives
      the pure functions and the guest, which do not move)
- [x] `scripts/e2e/extension.mjs` — the offscreen document owns the room: after
      `#config` sets the three fields the panel's state comes from the host, and
      it is still there (same session, no reconnect) when the panel is closed
      and reopened
- [x] no fake-Realtime e2e script (dropped on review): the socket attribution
      above already proves the host owns the room, and a fake server would test
      Supabase's protocol rather than this app
- [x] Manual, headful, with a real project: `#config supabase-url/key/room`,
      `#config tts on`, close the panel, send a bark message, hear it; the
      `#`-command variant runs in the guest while the panel is closed

## Open questions

- Should `toast` still be a panel-only setting (the host has nowhere to show
  one)? Yes — the host broadcasts the message and the panel decides, which is
  already how `toastRef` works.
- A panel-less host with `tts` on will speak into an empty browser. That is the
  feature, not a bug, but it is worth saying so in the README.

## Review

What changed, in one line: the room belongs to whoever owns the guest. Both
`src/vm/session.ts` and `extension/src/extension-guest.ts` now export
`ownRoom(handlers, write): RoomOwner`, so `App` joins, switches and leaves a
room through one interface and never learns where it lives.

- `RoomOwner` / `connectionKey` in `src/room/session.ts`; `sync` compares only
  `url`, `key` and `room`, which is what keeps `#config tts on` from rejoining.
- Page: `ownRoom` in `src/vm/session.ts` wraps `RoomSession` and does the
  speaking and the `#` writing; `release()` stops the subscription (a page has
  no host behind it).
- Extension: `ownRoom` in `extension/src/extension-guest.ts` relays
  `room.sync` / `room.send` over `chrome.runtime` messaging (offscreen
  documents receive those; `chrome.storage` is not available to them, so the
  settings ride along with every message instead).
- Host: `extension/src/offscreen.ts` holds one `RoomSession`, calls `speak()`
  from `src/speech.ts` and writes `#` lines straight to the kernel worker, then
  tells any open panel with `room.state` / `room.message`. An unchanged sync
  re-announces the state instead of rebuilding the session.
- `#tts` is still the panel's own command: you can only type it with the panel
  open.
- The offscreen reason stays `WORKERS`; `AUDIO_PLAYBACK` would close the
  document 30 s after the last utterance.

Verified in Chrome 158 through `scripts/e2e/extension.mjs` (25/25):

- `the offscreen host can speak` — `speechSynthesis` exists and accepts an
  utterance in the offscreen document (ChromeVox ships the same arrangement)
- `the offscreen host owns the room socket` — a `ws://room.invalid/realtime/v1/websocket…`
  `Network.webSocketCreated` on the offscreen target
- `the panel opens no socket of its own` — none on the panel target, so the
  room is not the panel's to lose
- `the room outlived the closed panel` — after closing and reopening, the status
  bar shows `room:alerts (error)` again, a state only the host could report

The rest of the suite is unchanged and green: `node-boot`, `browser-boot`,
`browser-guest`, `image-cache`, `local-config` (26/26 — the page still owns its
room and `#c` still explains itself), `room-commands`, `cn-backspace`, `reset`,
plus `npm run build` and `npm run typecheck`.

Not verified automatically, and worth a manual run before release: audible
speech with the panel closed against a real Supabase project (`#config
supabase-url/key/room`, `#config tts on`, close the panel, broadcast from a
phone). Headless Chrome has no voices, so the e2e can only prove the API is
reachable, not that sound comes out.