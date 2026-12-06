# almosterm

A browser terminal over a **real Linux kernel compiled to WebAssembly** — no
emulated shell, no shimmed file system. The kernel ([unkernel](https://github.com/pithings/unkernel),
Linux 7.x with a real MMU) boots Alpine in about a second; the guest's shell runs
on a pty that [xterm.js](https://xtermjs.org/) is wired straight into.

![version](https://img.shields.io/badge/version-0.3.0-blue)

## What you get

- **A real shell** — Alpine `ash` with job control, pipes, redirections, `vi`,
  `top`, `gcc`, everything the distro ships
- **`apk` package manager** — install packages from the internet into the guest,
  unmodified aarch64 binaries
- **`node` / `npm` / `npx` / `bun` / `uv`** — unkernel's shims fetch the current
  release on first use and run it in the guest
- **Real networking** — the guest's TCP goes through a [Wisp](https://github.com/MercuryWorkshop/wisp-protocol)
  proxy, so `curl`, `apk`, `git` and `ssh user@host` work as they do on a machine
- **Persistent disk** — the guest's root file system is kept in IndexedDB and
  survives reloads; **Reset disk** starts over
- **Drag & drop** — drop a file on the terminal and it lands in the guest's
  `/mnt/host/`
- **Sized at boot** — 4 CPUs and 1 GiB by default, `#config cpus 2` / `#config mem 2g`
  (or `?cpus=8&mem=2g` on the URL) to change, applied on the next reboot
  (shown in the status bar)
- **xterm.js ergonomics** — fit on resize (SIGWINCH), copy on select, clickable links
- **Local commands** — a `#` at the prompt is handled by the page, not the guest:
  `#reload` reloads, `#tts [text]` reads text (or the screen) aloud, `#config`
  joins a Supabase Realtime room, `#help` lists them

Only the userland is emulated: unmodified aarch64 Linux binaries run on a CPU
model linked into the kernel.

## Local commands

Typed at the start of a fresh prompt, `#` opens a line the guest never sees.
Ctrl+C drops it, backspace over the `#` leaves it.

| Command | Does |
| --- | --- |
| `#help` | List the local commands |
| `#reload` | Shut the guest down cleanly (disks flushed) and reload the page |
| `#tts [text]` | Speak `text` with the browser's speech synthesis, or the visible screen when no text is given |
| `#config [name [value]]` | Show or set the machine (Wisp servers, CPUs, memory) and room settings; `#config` alone prints them all |
| `#c <text>` | Send `text` into the joined Supabase room |

The same commands also run when a room message's text starts with `#` — see
[Commands from the room](#commands-from-the-room).

### Supabase Realtime room

`#config` joins the same room the bark clients use — the channel
`room:<name>:messages`, carrying `{id, type, content, timestamp, sender}`
frames — and shows each arriving message as a toast over the terminal (the
shell's own line is left untouched, so nothing is typed into the guest).
`#config tts on` also reads each message's body aloud — never its title, which
is only the sender or a bark headline.

```
#config supabase-url https://<project-ref>.supabase.co
#config supabase-key <anon or sb_publishable_… key>
#config supabase-room alerts
#config tts on                     # speak arriving messages (off by default)
#config toast off                  # silence the toast (on by default)
#config                            # current values, key redacted, plus room state
#config supabase-room default      # leave the room (the other values are kept)
```

The settings live in `localStorage` and survive a reload; the URL and room can
also be seeded at build time with `VITE_SUPABASE_*`. The status bar shows the
room's state once one is named. Toggling `tts` or `toast` never reconnects.

`#c` broadcasts the other way, as the same `ChannelMessage` frame the bark
clients send (`type: message`, this page's sender name, a fresh id and
timestamp), so a message typed here reaches every other member of the room:

```
#c build 412 is live          # -> sent · room:alerts:messages
```

It only sends while the room is connected; otherwise it says why
(`no room joined`, `the room is not connected`). The room's own copy is not
re-toasted or re-spoken, because broadcasts are received from others only.

### Commands from the room

A message arriving in the room is not only shown: when its text starts with
`#`, the rest of the line is typed into the guest and run as a shell command,
so a phone (the bark clients, say) can drive the VM — `#ls /etc`, `#apk add jq`,
`#df -h` from anywhere. Only the first line of a frame is used, and the `#` is
the marker, not part of the command.

```
#ls -la /                    # from a phone: the guest lists its root
#echo build $((1+1))         # from a phone: the guest answers `build 2`
```

The command lands on whatever the guest is showing, exactly like typing it
there — including a command that is still running, which receives the line on
its stdin. To keep the injected command from being glued onto something
half-typed at the prompt, the page kills the current input line (Ctrl+U) before
typing it; anything already typed there is lost.

Two cautions. Anyone who can broadcast into the joined room can run commands in
the guest, so only join rooms you trust — there is no allow-list, and the guest
has the network and a persistent disk. And a command sent by another `almosterm`
page is ignored, because every page broadcasts under that same name.

The client speaks Realtime protocol **1.0.0**, the same JSON wire format the
bark clients use: a broadcast leaves the browser as a text frame carrying
`{topic, event: "broadcast", payload}`. (`@supabase/supabase-js` defaults to
2.0.0, which wraps a broadcast in a binary envelope — fine between two v2
clients, unreadable to the rest of the room.)

## Requirements

A browser with [JSPI](https://github.com/WebAssembly/js-promise-integration):
Chrome/Edge 137+, Firefox 153+, Safari 27+. Older browsers get a clear
"cannot run the Linux guest" screen. First load fetches the kernel (~13 MB) and
the Alpine image (~4 MB).

## Getting started

```bash
npm install

# Dev server (fetches the guest image into public/distros on first run)
npm run dev

# Production build (Vite + Cloudflare plugin)
npm run build

# Run the production build locally (real Worker: isolation headers, image route)
npm run build && npm start

# Deploy to Cloudflare Workers (static assets)
npm run cf-deploy
```

## Configuration

The machine is sized at boot: `#config` in the page, `?cpus=8&mem=2g` on the
URL, or build-time defaults — in that order, so an unset setting keeps exactly
the default below.

`#config` names for the machine; a change applies on `#reload`, and `default`
restores the value from the URL or the build:

```
#config wisp wss://wisp.ttysvc.cc,wss://backup.example   # raced, first to answer wins
#config cpus 2                                          # 1–16
#config mem 2g                                          # 128m–8g, stored as MiB
```

A Wisp endpoint can be given as its web URL: `http://` and `https://` connect
as `ws://` and `wss://` with the same host and path, so
`#config wisp https://wisp.example.com/proxy` races
`wss://wisp.example.com/proxy`.

The URL parameter and build-time values it falls back to:

| URL parameter | Default | Does |
| --- | --- | --- |
| `?cpus=8` | 4 | Guest CPUs (1–16); each is a thread of its own on shared memory |
| `?mem=2g` | 1 GiB | Guest memory; `512m`, `2048` (MiB) or `2g` |

Build-time, through Vite env vars (see `.env.example`):

| Variable | Default | Does |
| --- | --- | --- |
| `VITE_WISP_URL` | `wss://wisp.ttysvc.cc` | Wisp endpoint(s) for the guest's network; comma-separated, raced; `http(s)://` is taken as `ws(s)://` |
| `VITE_DISTRO_URL` | `distros/alpine.erofs` next to the app | Guest image (erofs with an aarch64 userland) |
| `VITE_CPUS` | `4` | Default guest CPUs, overridden by `?cpus=` and `#config cpus` |
| `VITE_MEMORY_MIB` | `1024` | Default guest memory, overridden by `?mem=` and `#config mem` |
| `VITE_SUPABASE_URL` | none | Realtime project URL, until `#config supabase-url` sets one |
| `VITE_SUPABASE_KEY` | none | Realtime anon/publishable key, until `#config supabase-key` sets one |
| `VITE_SUPABASE_ROOM` | none | Realtime room to join, until `#config supabase-room` sets one |

More CPUs need a cross-origin isolated page (`Cross-Origin-Opener-Policy` +
`Cross-Origin-Embedder-Policy`, set by `worker/index.ts` and `vite.config.ts`)
and the kernel in a Web Worker, which is how it always runs: `worker/index.ts`
also serves `/distros/*` with Range support, which the worker's lazy image
reader needs and Cloudflare's asset server does not do. It answers the
reader's `If-None-Match` with a `304` too, so a reload revalidates the image
instead of pulling its 4 MB again.

`npm run fetch-distro [debian]` downloads (and SHA-256-verifies) the image that
matches the installed `unkernel` version. It runs automatically before `dev`
and `build`.

## How it works

```
xterm.js ──keys──▶ pty.write()                 src/components/Terminal.tsx
         ◀─bytes── pty.output                  src/vm/session.ts
                       │
   kernel worker: createKernel({ cpus, memoryMiB, distro, disks, net, mounts })
                       │
   Alpine guest ── eth0 ──▶ Wisp ──▶ TCP (apk, curl, ssh, npm)
                       │
        /data  ──▶ persistent data disk (IndexedDB)
        /mnt/host ◀── MemoryFs (drag & drop)
```

- `src/vm/session.ts` — boots the kernel, spawns the login shell on a pty,
  streams bytes, handles resize, shutdown, disk reset
- `src/vm/settings.ts` — the machine's `#config` values (Wisp servers, CPUs,
  memory) and what they resolve to when unset
- `src/components/Terminal.tsx` — xterm.js ↔ pty; no line editing here, the
  shell owns the prompt
- `src/vm/localCommands.ts` — `#reload`, `#tts`, `#config`, `#help`: input lines
  the page handles instead of forwarding to the guest
- `src/room/` — the Supabase Realtime session (`@supabase/supabase-js`): joins
  `room:<name>:messages`, maps a frame to `{title, text}`, and its persisted
  settings
- `src/App.tsx` — boot state machine, drag & drop, uptime counters
- `worker/index.ts` — serves the built assets; the app itself is a static SPA

`wrangler.jsonc` deploys the build as static assets with SPA fallback.

## Tests

End-to-end, no unit tests, one command:

```bash
npm run e2e                                # Node SDK boot + browser boot + guest features
E2E_PREVIEW=1 npm run e2e                  # the built app through `wrangler dev`
E2E_APP=https://ttysvc.cc/ node scripts/e2e/browser-boot.mjs   # a live deployment
E2E_QUERY='?cpus=2&mem=2g' node scripts/e2e/browser-boot.mjs   # URL overrides
```

- `scripts/e2e/node-boot.mjs` — the SDK boots, `exec()` works, poweroff is clean
- `scripts/e2e/browser-boot.mjs` — Alpine reaches a shell in headless Chrome, keys
  reach the guest, `poweroff` reaches the UI
- `scripts/e2e/browser-guest.mjs` — commands, disk persistence across a reload,
  the `/mnt/host` mount, and HTTPS from inside the guest over Wisp
- `scripts/e2e/image-cache.mjs` — a reload revalidates the guest image (bytes on
  the wire, not the whole 4 MB)
- `scripts/e2e/local-config.mjs` — `#config` sets, lists, persists and resets the
  machine and room settings, the reload boots with them, and the status bar follows

The browser tests drive Chrome over CDP from Node (no Playwright); each case has
a 10 s budget. Set `CHROME_PATH` if Chrome is not in a standard location.

## Limits

Inherited from unkernel: no IPv6, no ICMP beyond the gateway, no inbound
connections (reach guest servers with `vm.connect()`, or `ssh` out), and Wisp
does not forward a guest's half-close. A browser without shared memory
(cross-origin isolation, JSPI) boots on fewer CPUs: the status bar shows what
the guest actually got.

Because the kernel runs in a worker, the network is a spec, and a Wisp spec has
no resolver hook: the guest's DNS answers are placeholders in `198.18.0.0/15`
(`nslookup` shows `198.18.0.1`). Names still work — the Wisp server resolves
them when the guest connects, in its own `connect()` — but a name maps to one
address, so round-robin and CDN fan-out are lost, and a bad name fails at
connect time rather than at lookup. Nothing in the browser talks to a resolver.

## License

MIT
