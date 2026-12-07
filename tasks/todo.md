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
