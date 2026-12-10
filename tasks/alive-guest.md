# Feature: keep the guest alive across side-panel closes

Goal: `#reload` / `#reset` restart the machine, but closing the Chrome side
panel merely detaches the view. Reopening reattaches to the same kernel: the
shell, running processes and screen are still there.

## Design (probed first)

Chrome destroys a side-panel document on close, so the kernel cannot live in the
panel. It lives in an extension **offscreen document** (`chrome.offscreen`,
reason `WORKERS`):

- Offscreen docs are extension pages: cross-origin isolated via the manifest
  COOP/COEP, SAB/JSPI available, and they survive closing the side panel
  (verified: the document, its port and its worker kept running after the panel
  target was closed).
- The offscreen document owns the kernel worker (`kernel-worker.ts`) and a
  headless xterm mirror with `xterm-addon-serialize`. It keeps consuming pty
  output while no panel is attached.
- A panel attaches over `chrome.runtime.connect` (`almosterm.guest`), gets the
  serialized screen, writes it after `Terminal.clear()`, then receives live
  output. Multiple panels can attach (multi-window); all see the same guest.
- The service worker creates the offscreen document on request
  (`guest.ensure`), one at a time.
- `Guest.detach()` (new, optional) is what panel unmount calls; the web session
  keeps `shutdown()`. `Guest.restore()` writes the replayed screen.
- Chrome messaging is JSON: pty output is streamed-decoded to strings, dropped
  files are base64.

## Plan

- [x] `src/vm/session.ts` — optional `detach()` / `restore()` on `Guest`
- [x] `src/App.tsx` — `restore()` after `clear()`, `detach()` on unmount
- [x] `extension/public/manifest.json` — `offscreen` permission
- [x] `extension/public/sw.js` — `guest.ensure` → create the offscreen document
- [x] `extension/offscreen.html`, `extension/src/offscreen.ts` — session host,
      mirror, serialize/restore, ports, lifecycle
- [x] `extension/src/extension-guest.ts` — port transport + attach retry
- [x] `extension/src/chrome.d.ts` — the runtime APIs used
- [x] `vite.extension.config.ts` — offscreen entry
- [x] `scripts/e2e/extension.mjs` — a background job keeps running across a
      panel close; restored screen shows earlier output
- [x] README / task notes

## Review

- Probed first: an offscreen document has `crossOriginIsolated: true`, SAB and
  JSPI, blob workers work, and both the document and its worker kept running
  after the side-panel target was closed (tick counter 30 → 45 over 3 s).
- `npx tsc --noEmit` and `npm run build` clean.
- `scripts/e2e/extension.mjs` 13/13, 8.8 s end to end including Chrome start:
  boot, guest/local commands, 380 px layout, **close the panel**, reopen,
  restored screen (`before-2`), the job started before the close printed
  `woke-6`, the reattached panel typed `after-4` into the same shell, `#reload`
  booted a machine with none of that screen, no page errors.
- `npm run e2e` — 80/80 checks, exit 0; the web app is unchanged (it has no
  `detach`/`restore`, so App still shuts its guest down on unmount).
- First view of a session gets no restore (App's `clear()` keeps its prompt);
  only a reattaching view gets the serialized buffer, so boot-probe blank lines
  are not replayed.
- Chrome messaging is JSON: output is stream-decoded to strings (same UTF-8
  handling xterm does for bytes) and dropped files are base64.

## Notes for next time

- The offscreen document is created by the service worker (`createDocument` is
  not available from other contexts); the panel asks via `guest.ensure` and
  retries the port for 6 s because `createDocument` can resolve before the
  document's script has registered `onConnect`.
- Serialize before resize/reflow: the mirror is resized to the attaching
  panel's size first, and `xterm-addon-serialize` is written into a terminal of
  that same size.
- `xterm-addon-serialize@0.11.0` is the version that peers with the project's
  `xterm@5.3.0`; the scoped `@xterm/addon-serialize` needs `@xterm/xterm@5.5`.
- The restored buffer is capped at 1000 rows of scrollback (panel: 5000); the
  guest keeps its memory while detached, by design.
- A live reattach should not flash the boot screen: `BootScreen` now shows the
  boot card only after 400 ms of booting (a cold boot still gets it), and both
  HTML entry points paint `#0d0d1a` inline so there is no white first paint.
  Chrome's side-panel slide is browser UI, not ours.