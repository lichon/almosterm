# Feature: `#config` + Supabase Realtime room

Goal: a `#config` local command that stores `supabase-url` / `supabase-key` /
`supabase-room`, and a Supabase Realtime receiver that joins
`room:<room>:messages` and shows incoming `ChannelMessage` frames (same shape as
`bark-android` / `bark-desktop`). SDK: `@supabase/supabase-js`.

## Plan

- [x] `src/room/settings.ts` — `RoomSettings`, `VITE_SUPABASE_*` defaults,
      localStorage persistence, URL/room normalisation, key redaction,
      `describeRoomField` / `applyRoomField`
- [x] `src/room/session.ts` — `RoomSession` on `@supabase/supabase-js`:
      join the broadcast channel, map frames to `{title, text, sender}`,
      dedupe, status (`off` / `connecting` / `connected` / `error`), teardown,
      rebuild a closed channel
- [x] `src/vm/localCommands.ts` — `#config [name [value]]` via a `config`
      context API; `default` clears a field
- [x] `src/App.tsx` — settings state, room session effect, toast on message
- [x] `src/components/RoomToast.tsx` + CSS — non-intrusive message toast
      (never written into the pty, so the shell line is untouched)
- [x] `src/components/StatusBar.tsx` — room status item
- [x] `.env.example`, `src/vite-env.d.ts`, `README.md` — document the command
- [x] `scripts/e2e/local-config.mjs` — `#config` sets/shows/clears a field,
      persists it, and the status bar reflects the room; wired into `npm run e2e`
- [x] `#config tts on|off` — speak arriving room messages (shared `src/speech.ts`
      with `#tts`); toggling it does not rejoin the room
- [x] `#c <text>` — broadcast a `ChannelMessage` into the joined room (sender
      `almosterm`, uuid id, ISO timestamp); refuses politely when the room is off

## Notes / decisions

- The anon key is required by the Realtime handshake, so `supabase-key` is a
  third field next to the requested url and room.
- Messages are displayed, not injected into the guest: writing to the pty would
  land in the shell's command line.
- No manual reconnect loop: the SDK reconnects the socket and rejoins channels;
  only a `CLOSED` channel is rebuilt here.

## Review

Verified with `npm run typecheck`, `npm run build`, `npm run e2e` (27 checks,
including the new `local-config.mjs`) and a live run against the hosted
`bark` Supabase project: the app joined `room:<name>:messages`, the status bar
said `connected`, and both message shapes — a Bark-style `content` object with
`title`/`body`, and a plain string with `sender` — appeared in the toast (title
from `sender`, room as the group). A wrong key showed `(error)` with
`transport failure` and left the page error-free.

Second live run for speech: with `#config tts on` a broadcast spoke
`Ana. build 412 is live` and stayed connected; after `#config tts off` the next
message still toasted but was not spoken. `#config tts maybe` is refused with
`tts takes on or off`.

Live run for `#c`: `#c hello from almosterm` printed
`sent · room:<name>:messages`, and a second client listening on the room got
`{type:'message', content:'hello from almosterm', sender:'almosterm', id, timestamp}`.
The sending page showed no toast and spoke nothing for its own message.

Protocol fix: the SDK defaults to Realtime 2.0.0, which sends a broadcast as a
**binary** envelope (`kind 3 / userBroadcastPush`). CDP `Network.webSocketFrameSent`
showed that, so the client now passes `realtime: { vsn: '1.0.0' }` and the same
check shows a JSON **text** frame (opcode 1) with
`{topic, event:'broadcast', payload:{...}}`. Cross-version was checked both ways
against the hosted project: a protocol-2.0.0 peer (plain `createClient`) receives
`#c` messages and its own broadcasts still toast in the app.

Not done on purpose: no send path (`#config` only receives), and messages are
never written to the pty — that would land them in the shell's command line.
The SDK owns the reconnect loop; only a channel that reports `CLOSED` is rebuilt
here after 3s.
