# Feature: keyboard shortcut to open the panel and focus the terminal

Goal: `Ctrl+Shift+Y` (`Command+Shift+Y` on macOS) opens the side panel and
focuses the terminal input; if the panel is already showing, typing must still
reach the terminal.

## Changes

- `extension/public/manifest.json` — `commands.focus-guest` with the suggested
  keys and a description (listed at `chrome://extensions/shortcuts`)
- `extension/public/sw.js` — remembers the focused window from
  `windows.onFocusChanged` / `tabs.onActivated` / `tabs.onUpdated` and calls
  `sidePanel.open` **synchronously** in `commands.onCommand` (an `await` before
  it loses the command's user gesture on some Chrome versions), then asks the
  panel to focus, retrying while the panel loads
- `extension/src/panel.tsx` — answers `guest.focus` by focusing
  `.xterm-helper-textarea`; no answer until the terminal has mounted, so the
  worker retries
- `extension/src/chrome.d.ts` — `runtime.onMessage`
- `scripts/e2e/extension.mjs` — the command is registered with its shortcut, the
  worker's focus request puts focus on the terminal textarea, and a panel
  without window focus shows the click/F6 hint
- `extension/public/sw.js` — if Chrome does not give the open panel keyboard
  focus, injects a capture bar into the active page (via `chrome.scripting` +
  the command's `activeTab` grant) and forwards keys/text/paste to the guest;
  Escape or a click stops it. On restricted pages it sends `guest.hint`
- `extension/src/panel.tsx` — the focus reply reports `document.hasFocus()`;
  `guest.hint` shows “Click the terminal to type” for 5 s
- `extension/public/manifest.json` — `activeTab`, `scripting`
- `extension/src/offscreen.ts` — `guest.input` messages write to the kernel pty
- `README.md` — shortcut, capture fallback, and the Chrome focus limitation documented

## Review

- Probed in Chrome 158 with a real click: synchronous, callback, and awaited
  `sidePanel.open` all keep the gesture there; older Chrome drops it at an
  `await`, hence the synchronous path with an async fallback
  (`WINDOW_ID_CURRENT`, then the active tab's window).
- Focus probe (headless and headful, with a real panel beside a web tab):
  - the **first show** of a panel gets window focus (`document.hasFocus()` true);
  - `open({windowId})` or `open({tabId})` on an already-shown panel resolves but
    leaves focus on the page;
  - `close()+open()`, close/wait/open, and disabling/re-enabling a tab entry do
    not restore focus; `window.focus()` in the panel has no effect either.
  This matches [crbug 486495151](https://issues.chromium.org/issues/486495151):
  Chrome only gives focus on show, and an extension cannot re-show an open
  panel. `F6` (Chrome's own side-panel focus key) works because it is
  browser-level; the terminal's `window` focus handler then focuses xterm.
- F6 was not a usable fallback either: it lands on the omnibox first in Chrome
  158, so the user still could not type into the panel.
- Hence the page capture: when the focus reply says `focused: false`, the
  shortcut injects a self-contained capture function into the active tab
  (activeTab is granted by the command). A hidden textarea takes the keys
  (printable text via the `input` event, IME via composition events, paste via
  the paste event, everything else mapped in `keydown`), a bar at the top says
  “Typing to almosterm · Esc to stop”, and Escape/click/blur ends it.
  Restricted pages fall back to the panel hint “Click the terminal to type”.
- Capture probe (temporary `<all_urls>` build, since the e2e cannot press the
  real command and get its activeTab grant): injected the bar into
  `https://example.com`, typed `echo capture-$((6+6))` with CDP, got exactly
  `capture-12` in the guest, and Escape removed the bar. The first attempt
  doubled every character: an SW relay was forwarding the same content-script
  message the offscreen document already receives directly. Removing the relay
  fixed it; page `keydown` propagation is also stopped for printable keys so
  site shortcuts do not fire while capturing.
- `npx tsc --noEmit` clean; extension rebuilt (`npm run build:extension`).
- `scripts/e2e/extension.mjs` 19/19: shortcut registered as `Ctrl+Shift+Y`, the
  service worker's `guest.focus` returns `{ok:true, focused}`, the textarea is
  `activeElement`, `guest.hint` shows the click hint, and a `guest.input`
  message runs `echo bridge-10` in the guest. Reattach and `#reload` checks
  still pass. (The page-injection half needs the command's activeTab grant, so
  it is covered by the capture probe above rather than the e2e.)
