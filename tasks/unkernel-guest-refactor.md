# Refactor: unkernel as the virtual environment

Status: **done** — the emulated environment (zenfs VFS + just-bash + almostnode)
is replaced by a real Linux guest from `unkernel`. `npm run e2e` is green in the
dev server and against the production build.

## Decisions (signed off)

1. Scope: delete the zenfs/just-bash/almostnode stack outright — done.
2. Network: Wisp, configurable at build time, default `wss://wisp.ttysvc.cc` — done.
3. Distro: pin Alpine (~4 MB), fetched and SHA-256-verified at build time — done.

## What landed

- [x] `src/vm/session.ts` — boots the kernel (`kernel` from `unkernel/unkernel.wasm?url`,
      Alpine distro, bundled data disk in IndexedDB, Wisp + DoH network, `/mnt/host`
      MemoryFs), spawns the login shell on a pty, streams bytes, resize, shutdown, wipe
- [x] `src/vm/config.ts` — `VITE_WISP_URL` / `VITE_DISTRO_URL` / `VITE_DOH_URL` /
      `VITE_MEMORY_MIB`, defaulting to `wss://wisp.ttysvc.cc` and `distros/alpine.erofs`
- [x] `src/components/Terminal.tsx` — xterm.js ↔ pty only (theme, fit, links,
      clipboard, copy on select, drag & drop)
- [x] `src/App.tsx` — boot state machine, keystroke buffering before the shell is up,
      drag & drop into `/mnt/host`, uptime/disk counters, reboot/reset
- [x] `src/components/BootScreen.tsx`, `src/components/StatusBar.tsx` — boot/off/error
      overlay and guest status bar
- [x] kernel runs in a worker: `cpus` (default 4) and `memoryMiB` (default 1 GiB),
      overridable with `?cpus=`/`?mem=`, disks and net as specs, COOP/COEP headers
- [x] `worker/index.ts` serves `/distros/*` with Range support (Cloudflare's asset
      server ignores `Range`), so the worker's lazy image reader works
- [x] `scripts/fetch-distro.mjs` — image pinned to the installed `unkernel` version,
      size + SHA-256 checked, offline-tolerant when the image is already there
- [x] `worker/index.ts` — static assets only; `wrangler.jsonc` gets an `ASSETS`
      binding and SPA fallback
- [x] Deleted: `src/fs/`, `src/tools/`, `src/store/`, `src/hooks/`, `src/bash.tsx`,
      `src/utils.ts`, the three dialog components, `test/`, `vitest.config.ts`
- [x] Deps dropped: `@zenfs/core`, `@zenfs/dom`, `almostnode`, `just-bash`, `ssh2`,
      `crypto-js`, `hono`, `uuid`, `zustand`, `vitest`, `@testing-library/react`
- [x] `README.md` rewritten, `.env.example` added

## Verification

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npm run build` | clean (13 MB wasm + 4 MB image emitted) |
| `npm run e2e` | 14/14 checks (Node SDK, browser boot, guest features) |
| `E2E_PREVIEW=1 npm run e2e` (boot + guest) | 9/9 checks against the built bundle |

Booting Alpine to a shell takes ~0.85 s in headless Chrome on this machine.

## Notes for next time

- Workers static assets answer before the Worker unless `assets.run_worker_first`
  is on; without it the isolation headers and the image route never run in
  production (`wrangler dev`/deploy hid this, `vite dev` did not).
- Asset responses have immutable headers: clone them into a new `Response`
  instead of mutating (`isolated()` in `worker/index.ts`).
- `env.ASSETS.fetch(new Request(url, request))`, not `fetch(request)`: the latter
  404s in `wrangler dev --local`.
- `E2E_PREVIEW` now runs `wrangler dev`, because `vite preview` does not run the
  Worker (no isolation, no Range).

- Worker mode takes disks and **net** as specs only, and the Wisp spec has no
  `lookup`: the guest sees placeholder DNS answers (`198.18.0.1`) and the Wisp
  server resolves names at `connect()` time. The earlier `src/vm/dns.ts`
  (DNS query as a UDP/53 Wisp stream) is gone with inline mode — it only worked
  with a programmatic backend, which cannot cross to the worker.
- Anything that needs real answers in the guest needs unkernel to accept a
  `lookup` in the Wisp spec (the same hook Tailscale's tunnel already has).

- The guest's prompt script reads the terminal directly while it measures the
  cursor (DSR), so keystrokes typed right after `spawn()` are swallowed. The fix is
  in `session.ts`: probe with an empty line until the pty answers with a fresh
  prompt, then report ready (and clear the probe lines in `App`).
- Cloudflare's static asset server (and `vite preview`) answer Range requests with
  `200` and the whole body, so a lazily-read distro URL fails there with "server
  does not support Range requests". The image is now fetched whole at boot and
  wrapped in a read-only `BlockDevice` (`ImageDisk` in `session.ts`), which works
  on any host.
- `E2E_APP=https://… node scripts/e2e/browser-boot.mjs` tests a live deployment.
- The guest's `lookup()` runs over the Wisp connection too (`src/vm/dns.ts`): a DNS
  query goes out as a UDP/53 stream and the relay answers it, so there is no
  browser-side DoH call and no `VITE_DOH_URL`.
- `disks: [{ kind: 'data', template: 'bundled', name }]` works inline; `openDataDisk`
  needs the template from a compiled module, which only worker mode has.
- DoH and the guest's TCP both need a reachable endpoint: in a filtered network,
  `example.com` may fail while `api.github.com` works. The e2e pins `api.github.com`.
