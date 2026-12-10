# Feature: almosterm as a Chrome side-panel extension

Goal: install the Linux-in-the-browser guest as an MV3 Chrome extension whose
side panel holds the same xterm.js terminal over the Alpine guest, fully
offline, with the local `#` commands, drag & drop, persisted disk and room
feature intact.

## Decisions (probed in real Chrome first)

1. **Kernel transport**: the kernel runs **inline in our own dedicated module
   worker**, with the distro served from an in-memory read-only `BlockDevice`.
   - `chrome-extension://` answers a Range request with `200` and no
     `Content-Range`, which unkernel's lazy image disk rejects. `worker: true`
     only takes a distro URL or an HTTP spec, so the image is read whole and
     passed inline.
   - MV3 **refuses `blob:` in the page CSP**, which `worker: true` needs for
     unkernel's kernel worker. Inline in our worker needs no blob kernel worker,
     and the panel's thread stays free.
   - Extension pages are cross-origin isolated through the manifest's
     `cross_origin_embedder_policy`/`cross_origin_opener_policy`, so SMP works:
     the guest runs on 4 CPUs inside our inline worker (verified via
     `stats().cpus`).
2. **Shared UI**: the extension renders `src/App.tsx` unchanged. Only
   `./vm/session` is aliased (Vite plugin alias) to `extension/src/extension-guest.ts`,
   which implements the same `Guest` interface over `postMessage`.
3. **No network requirement**: kernel + image + manifest are in the package.
   Wisp networking still works when configured.

## What landed

- [x] `extension/public/manifest.json` — MV3, `sidePanel`, action opens it,
      COOP/COEP, CSP `script-src 'self' 'wasm-unsafe-eval'` (no `blob:`)
- [x] `extension/public/sw.js` — `openPanelOnActionClick`
- [x] `extension/public/icons/` — 16/32/48/128 icons drawn from the existing mark
- [x] `extension/sidepanel.html`, `extension/src/panel.tsx` — mount the shared `App`
- [x] `extension/src/kernel-worker.ts` — in-memory `ImageDisk`, boot, pty I/O,
      file drops, stats, sync/shutdown/wipe over messages
- [x] `extension/src/extension-guest.ts` — worker proxy that matches `Guest`
- [x] `src/vm/session.ts` — `GuestHost` (worker on/off, distro URL or disk,
      reload hook); web defaults unchanged
- [x] `src/vm/config.ts` — `DISTRO_URL` no longer assumes `document` (the kernel
      worker imports the same module)
- [x] `vite.extension.config.ts`, `scripts/build-extension.mjs`,
      `npm run build:extension` — build to `dist-extension/`, copy the image
- [x] `src/styles/terminal.css` — status bar wraps / buttons right-align below
      520 px
- [x] `scripts/e2e/extension.mjs` + `npm run e2e:extension`, wired into `npm run e2e`;
      loads the unpacked build with `Extensions.loadUnpacked` (Chrome 137+
      refuses `--load-extension`, needs `--enable-unsafe-extension-debugging`)
- [x] `README.md` — build/load instructions, how it works, tests, limits

## Review

- `npx tsc --noEmit` clean; `npm run build` (web) clean.
- `npm run e2e`: **71/71 checks**, exit 0, including the new extension suite:
  loads unpacked, boots offline in ~1.3 s, `uname -a` and `#config` run in the
  panel, guest on 4 CPUs, toolbar behavior on, no horizontal overflow at 380 px,
  no page errors. Screenshot checked at 380×800
  (`tmp/extension-panel.png`): terminal full height, two-row wrapped status bar.
- Web regressions: `browser-boot.mjs` 6/6 (still 4 CPUs via `worker: true`),
  `local-config.mjs` 26/26 (config fields, persistence unchanged).

## Notes for next time

- Chrome 137+ branded builds ignore `--load-extension`; load via
  `Extensions.loadUnpacked` on the browser-level CDP socket (the e2e does this).
  `--enable-unsafe-extension-debugging` is required for the command.
- An MV3 CSP that mentions `blob:` fails to load ("Insecure CSP value"), but a
  blob worker is still allowed by the default policy.
- Extension pages get `crossOriginIsolated` from the manifest COOP/COEP keys;
  no HTTP headers can be set for `chrome-extension://`.
- Keep `src/vm/config.ts` free of `document`/`window` at module scope: the
  kernel worker imports the same settings modules.