# Feature: `#reset` replaces the status-bar buttons

Goal: the side-panel-friendly status bar loses its **Reboot** and **Reset disk**
buttons; rebooting stays on `#reload`, and wiping the disk becomes `#reset`
(same confirmation as the old button).

## Changes

- `src/components/StatusBar.tsx` — dropped `onReboot`/`onWipe` and both buttons
- `src/App.tsx` — no button props; the local-command context gains
  `reset: handleWipe`
- `src/vm/localCommands.ts` — `LocalCommandContext.reset()` and the `#reset`
  command (wipes the disk through `Guest.wipe()`, which reloads)
- `src/styles/terminal.css` — removed the now-unused `.status-bar__btn` rules
- `README.md` — local-commands table and the persistent-disk bullet
- `scripts/e2e/reset.mjs` — new: no status-bar buttons, `#help` lists `#reset`,
  confirmation accepted, page reloads, and a file written before the reset is
  gone; wired into `npm run e2e`

## Review

- `npx tsc --noEmit` clean.
- `scripts/e2e/reset.mjs` 5/5; the marker is computed
  (`echo kept-$((40+2))`) so the typed line cannot satisfy the check.
- `npm run e2e` — **76/76 checks**, exit 0 (all previous suites unchanged).
- Side panel at 380 px: one-row status bar with no buttons
  (`tmp/extension-panel.png`).
