# Feature: room messages that start with `#` run in the guest

Goal: a Supabase room message whose text starts with `#` is typed into the guest
pty and run as a shell command (e.g. `#ls -la` runs `ls -la` in Alpine), so a
phone can drive the VM. The `#` local commands typed at the page's prompt are
untouched, and text without a `#` only shows in the toast.

## Plan

- [x] `src/room/session.ts` — export the sender name this page broadcasts with
- [x] `src/room/commands.ts` — `roomCommand(message)` (first line only, `#`
      marker stripped, ignore frames naming this page) and
      `runRoomCommand(message, write)` typing `Ctrl+U line \r` into the guest
- [x] `src/App.tsx` — feed arriving room messages to the guest writer
- [x] `README.md` — document the behaviour, the Ctrl+U clear, the trust cost
- [x] `scripts/e2e/room-commands.mjs` — filtering, the exact bytes written, and a
      replay of those bytes as real keystrokes into the live guest; wired into
      `npm run e2e`

## Notes / decisions

- The bytes are `\x15` (Ctrl+U, kill the prompt line) + command + `\r`, so a
  half-typed line cannot be glued onto the incoming command. The cost is that
  such a half-typed line is discarded — documented.
- Frames naming this page as the sender are ignored: someone broadcasting
  `#c #ls` would otherwise type `ls` into the guest through the room echo. Every
  `almosterm` page shares that name, so one page cannot drive another; documented
  rather than solved.
- No toast of its own: the incoming message is already shown there (when the
  toast is on) and the guest's own output is the result.
- Inherent to a pty: if the guest is mid-command, the line goes to that process's
  stdin. Nothing is unsandboxed beyond what a trusted room already implies.

## Review
- `npx tsc --noEmit` clean; `scripts/e2e/room-commands.mjs` 11/11 checks; the
  typed `#` path still passes `local-config.mjs` (19/19) — `localCommands.ts`
  ended up unchanged, so nothing in the page's own command handling moved.
- `harness.mjs` gained `pressKey(key, code, modifiers)` so the e2e can press
  Ctrl+U for real; the test types `half typed`, presses Ctrl+U, types
  `echo room-command-$((1+1))` and waits for `room-command-2` — proof that the
  bridge's byte sequence runs a clean command in the guest.
- Not covered by e2e: the socket itself (no Supabase project, as before).

---

# Fix: CN backspace corrupted the local `#` editor

Goal: backspacing a Chinese glyph (or emoji) in a local `#` command line left a
half-erased glyph on screen and could split a surrogate pair.

## Changes
- `src/vm/localCommands.ts`: backspace now erases the last **code point**, not
  code unit (`[...buffer].pop()` + `join`), and echoes `\b \b` once per terminal
  **column** the glyph occupies (`columnsOf`: East-Asian wide + emoji = 2). This
  clears a full wide glyph and removes emoji whole.
- `scripts/e2e/harness.mjs`: `pressKey` takes an optional explicit virtual key
  code so named keys (Backspace=8, Delete=46) can be pressed for real.
- `scripts/e2e/cn-backspace.mjs`: new e2e — backspace over CJK/emoji in the local
  editor; wired into `npm run e2e`.

## Review
- `npx tsc --noEmit` clean.
- `scripts/e2e/cn-backspace.mjs` 5/5; `local-config.mjs` 22/22 (unchanged path);
  guest CJK backspace/Delete verified against the real busybox ash shell.
- The guest pty path was never broken — busybox ash edits CJK correctly; only the
  page's own `#` line editor was.

---

# Feature: configurable `tts-speed` (default 2.0)

Goal: the speech rate used for room messages and `#tts` is a setting, default 2.0.

## Changes
- `src/speech.ts`: `speak(text, rate?)` sets `utterance.rate` when a finite rate is given.
- `src/room/settings.ts`: new `ttsSpeed` field (default `2`) in `RoomSettings`,
  `ROOM_FIELDS`, the property map, defaults, loader, `describe`, and `apply`;
  `tts-speed` accepts a number in the Web Speech API's 0.1–10 range (`parseSpeed`,
  mirroring the existing `cpus` range check) and is persisted with the room.
- `src/App.tsx`: the room's `onMessage` speaks at `ttsSpeedRef`; the local-command
  context exposes `ttsSpeed()`; the bad-value message is now field-aware.
- `src/vm/localCommands.ts`: `#tts` reads at `context.ttsSpeed()`.
- `scripts/e2e/local-config.mjs`: four new checks (default shows `2`, set to
  `3.5`, non-numeric rejected, `default` resets) + the field list and persistence
  assertion now include `tts-speed`.

## Review
- `npx tsc --noEmit` clean.
- `local-config.mjs` 26/26 (was 22; +4). Listing shows `tts-speed 2`; persisted
  `{"ttsSpeed":2}`. `cn-backspace.mjs` 5/5 still green on the combined tree.
- Both call sites of `speak` pass the rate; no other callers or context
  implementers exist.
