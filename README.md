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
  survives reloads; `#reset` wipes it and boots a fresh system
- **Drag & drop** — drop a file on the terminal and it lands in the guest's
  `/mnt/host/`
- **Sized at boot** — 4 CPUs and 128 MiB by default, `#config cpus 2` / `#config mem 2g`
  (or `?cpus=8&mem=2g` on the URL) to change, applied on the next reboot
  (shown in the status bar)
- **Chrome side panel** — `npm run build:extension` packages the same terminal as
  an MV3 extension that boots the guest offline from its bundled image, keeps it
  running when the panel is closed, and opens it with `Ctrl+Shift+Y`
  (`Command+Shift+Y` on macOS), focusing the terminal
- **Browser tools for an agent** — the extension's offscreen host speaks MCP:
  nine tools to open and drive tabs (`snapshot` reads a page as an
  accessibility tree with `ref`s, `click`/`type` take them), for an agent on the
  other end of a `chrome.runtime` port
- **xterm.js ergonomics** — fit on resize (SIGWINCH), copy on select, clickable links
- **Local commands** — a `#` at the prompt is handled by the page, not the guest:
  `#reload` reloads, `#reset` wipes the disk, `#tts [text]` reads text (or the
  screen) aloud, `#config` joins a Supabase Realtime room, `#help` lists them

Only the userland is emulated: unmodified aarch64 Linux binaries run on a CPU
model linked into the kernel.

## Local commands

Typed at the start of a fresh prompt, `#` opens a line the guest never sees.
Ctrl+C drops it, backspace over the `#` leaves it.

| Command | Does |
| --- | --- |
| `#help` | List the local commands |
| `#reload` | Shut the guest down cleanly (disks flushed) and reload the page |
| `#reset` | Wipe the guest disk (after a confirmation) and boot a fresh system |
| `#tts [text]` | Speak `text` with the browser's speech synthesis, or the visible screen when no text is given |
| `#config [name [value]]` | Show or set the machine (Wisp servers, CPUs, memory) and room settings; `#config` alone prints them all |
| `#c <text>` | Send `text` into the joined Supabase room |
| `#mcp [call|tools]` | Call the browser tools the Chrome extension serves ([details](#browser-tools-for-an-agent)) |

The same commands also run when a room message's text starts with `#` — see
[Commands from the room](#commands-from-the-room).

### Supabase Realtime room

`#config` joins the same room the bark clients use — the channel
`room:<name>:messages`, carrying `{id, type, content, timestamp, sender}`
frames — and shows each arriving message as a toast over the terminal (the
shell's own line is left untouched, so nothing is typed into the guest).
`#config tts on` also reads each message's body aloud — never its title, which
is only the sender or a bark headline, and never a message that is only a link:
the URL is opened instead (see [Commands from the room](#commands-from-the-room)).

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

The room is joined by whichever context owns the guest. On the web that is the
page, so a reload rejoins it; in the Chrome extension it is the offscreen
document that keeps the guest running, so a **closed panel leaves the room
joined**: messages still arrive there, are still spoken, and a `#` line still
runs in the guest. Reopening the panel shows where the room stands and resumes
its toasts — and it is the host, not the panel, that opens the socket.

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

A frame whose text is **only a URL** (`https://…`, nothing else on the line) is
opened instead, as a new tab in the user's Chrome — a phone pastes a link and
the page appears where their logins already are. It is not read aloud even with
`tts` on (spelling out a URL helps nobody), and it needs the extension: the
browser tools live in its host, so the web build only toasts it. Prose that
mentions a link stays a message.

Two cautions. Anyone who can broadcast into the joined room can run commands in
the guest, so only join rooms you trust — there is no allow-list for `#` lines,
and the guest has the network and a persistent disk. A URL from the room reaches
the browser through one tool only (`open_url`): a broadcast cannot read, click or
run JavaScript in the user's tabs. And a command sent by another `almosterm`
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

# Chrome extension (MV3 side panel) into dist-extension/
npm run build:extension
```

## Chrome extension

`npm run build:extension` writes `dist-extension/`, a self-contained MV3
extension: the React app, the kernel (13 MB), the Alpine image (4 MB) and the
icons all ship inside it, so the guest boots offline. Load it from
`chrome://extensions` → *Developer mode* → *Load unpacked* → `dist-extension/`,
then click the toolbar icon to open the terminal in the side panel.

While the browser is focused, **`Ctrl+Shift+Y`** (`Command+Shift+Y` on macOS)
opens the panel and puts the cursor back in the terminal; when the panel is
already showing, the shortcut only focuses it. Rebind it at
`chrome://extensions/shortcuts`.

The panel is the same `src/App.tsx`; only the transport differs:

- `extension/src/extension-guest.ts` is aliased over `src/vm/session.ts` and
  talks to the extension's **offscreen document** (`extension/src/offscreen.ts`),
  which owns the guest. Chrome destroys a side-panel document when it closes,
  so the kernel cannot live in the panel: closing the panel only drops the port,
  the pty keeps running, and reopening attaches to the same session — the shell,
  its processes, and the screen (serialized from a headless xterm mirror with
  `xterm-addon-serialize`) all come back. `#reload` / `#reset` restart the
  machine; nothing stops it otherwise.
- The kernel runs **inline in a dedicated worker of the offscreen document**. MV3
  refuses `blob:` in the page CSP, which unkernel's `worker: true` mode needs,
  and `chrome-extension://` answers a Range request with `200`, so the bundled
  image cannot be read lazily: the whole image is loaded into a read-only block
  device instead. The manifest's COOP/COEP keep the offscreen document and its
  worker cross-origin isolated, so `#config cpus` works as on the web (4 by
  default).
- Reopening a live panel paints the terminal directly: the boot card (and its
  spinner) is delayed 400 ms, so a fast reattach never flashes it, and the page
  paints its dark background before the stylesheet loads. Chrome's own
  side-panel slide-in is browser UI; an extension cannot turn that off.
- The **room** is the guest host's as well: the offscreen document holds the
  subscription, so `tts` keeps speaking, `#` lines from the room keep running and
  a URL pasted into the room opens a tab while the panel is closed. The panel
  only sends settings and shows what the host reports (`room.state` /
  `room.message` over `chrome.runtime` messaging).
- Everything else — local commands, rooms, drag & drop, the persisted data
  disk in IndexedDB, `#config wisp` networking — behaves as on the web. The
  side panel's narrow layout wraps the status bar instead of overflowing.
  Opening the panel in a second window attaches a second view to the same
  guest.

### Browser tools for an agent

The extension also exposes an **MCP server** for agents: nine tools to list,
open and close tabs, navigate, read a page as an accessibility tree, click, type
and evaluate an expression, plus one that opens the extension's own page in
Chrome (`chrome://extensions/?id=…`, where its permissions, shortcut and errors
live). The server lives in the offscreen document (the one
context that outlives the panel), and the privileged half — `chrome.tabs`,
`chrome.scripting` — runs in the service worker, which an offscreen document
may not use.

From the terminal, `#mcp` is a client of it:

```
#mcp                                   how to use it
#mcp tools                             the tools it serves
#mcp call open_url {"url":"https://example.com"}
#mcp call snapshot {"tabId":1234}
#mcp call list_tabs
#mcp {"method":"tools/list"}           any JSON-RPC request, verbatim
```

A tool's answer is printed as text, so `#mcp call snapshot {"tabId":…}` puts the
page's accessibility tree on the terminal — refs and all — and `#mcp call click
{"tabId":…,"ref":9}` uses one. On the web build `#mcp` says where the tools
live instead: they belong to the extension's offscreen host.

```js
// In any extension page (the console of sidepanel.html, a DevTools snippet):
const port = chrome.runtime.connect({ name: 'almosterm.agent' });
let id = 0;
const rpc = (method, params = {}) =>
  new Promise((resolve) => {
    const mine = ++id;
    port.onMessage.addListener(function listen(message) {
      if (message.id !== mine) return;
      port.onMessage.removeListener(listen);
      resolve(message);
    });
    port.postMessage({ jsonrpc: '2.0', id: mine, method, params });
  });

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'me', version: '0' } });
const opened = await rpc('tools/call', { name: 'open_url', arguments: { url: 'https://example.com' } });
```

`snapshot` returns the page as indented `role "name" [ref=N]` lines; `click` and
`type` take those refs, and a ref keeps its number across snapshots so
`snapshot {diff: true}` reports only what changed. `evaluate` runs in the page's
own world, so a strict Content-Security-Policy can refuse it.

### From inside the guest

The guest has no `chrome.*`, so the host publishes a **mailbox** in the shared
`/mnt/host` directory and a **stdio shim** that speaks MCP over it:

| Path | What it is |
| --- | --- |
| `/mnt/host/mcp/req` | append one JSON-RPC line per request |
| `/mnt/host/mcp/res` | one reply line per request, in the order answered, matched by the `id` you chose |
| `/mnt/host/mcp/mcp-hostfs` | an MCP stdio server — a shell script, executable, nothing to install |
| `/mnt/host/mcp/mcp.json` | a client config naming it |
| `/mnt/host/mcp/SKILL.md` | the instructions for an agent using it |

So an agent in the guest needs one line of configuration — no `apk`, no build
step, no socket:

```json
{ "mcpServers": { "almosterm": { "command": "/mnt/host/mcp/mcp-hostfs", "args": [] } } }
```

By hand it is a pipe:

```sh
printf '%s
' '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}'   | /mnt/host/mcp/mcp-hostfs
```

The shim is a `while read` loop: it appends the request, waits for the matching
`id` in `res`, prints the reply, and answers `-32000` itself if the host stays
silent for 30 s. It ignores notifications (no `id`, no answer) and flushes one
line per reply, which is what an stdio client expects.

`req` is polled every 200 ms and read incrementally, so appending is all a client
does (`> req` also works: a shorter file restarts the reader). `res` is a
*computed* file — re-evaluated on every open — because the guest caches what it
reads: a reply file it opened while empty would otherwise stay empty to it
forever. That is why `cat`, `grep` and the shim's poll all see the bytes that
exist now.

`SKILL.md` is the same file as `skills/almosterm/SKILL.md` in this repository,
bundled into the extension so the two cannot drift. It is what an agent should
read before driving the browser: when to open a page instead of fetching it, the
`snapshot` → ref → `click`/`type` loop, and what each error means. Point an agent
outside the VM at it by copying or linking the directory —
`~/.pi/skills/almosterm` for Pi, `~/.claude/skills/almosterm` for Claude Code.

Two costs to know about. The manifest asks for **`<all_urls>`** and `tabs`: a
tool that cannot script the page you are looking at is useless, and `activeTab`
(granted only by clicking the icon) is revoked as soon as the tab navigates. And
anything that can open an `almosterm.agent` port can drive the browser: today
that is only this extension's own pages, which is why the port is the whole
authorisation story. The guest gets its own transport with the full tool list;
the room gets a narrower one — a broadcast may call `open_url` and nothing else.

Not there yet: real input events, canvas/WebGL pages, file pickers and network
capture need `chrome.debugger` (which shows a permanent "almosterm started
debugging this browser" bar), so they are a separate opt-in.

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
| `?mem=2g` | 128 MiB | Guest memory; `512m`, `2048` (MiB) or `2g` |

Build-time, through Vite env vars (see `.env.example`):

| Variable | Default | Does |
| --- | --- | --- |
| `VITE_WISP_URL` | `wss://wisp.ttysvc.cc` | Wisp endpoint(s) for the guest's network; comma-separated, raced; `http(s)://` is taken as `ws(s)://` |
| `VITE_DISTRO_URL` | `distros/alpine.erofs` next to the app | Guest image (erofs with an aarch64 userland) |
| `VITE_DNS_SERVERS` | `1.1.1.1,8.8.8.8` | Resolvers the guest asks (comma-separated IPv4); empty keeps unkernel's placeholder answers |
| `VITE_CPUS` | `4` | Default guest CPUs, overridden by `?cpus=` and `#config cpus` |
| `VITE_MEMORY_MIB` | `128` | Default guest memory, overridden by `?mem=` and `#config mem` |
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
- `extension/src/mcp/` — the MCP server: `core.ts` (JSON-RPC, one session per
  transport), `tools.ts` (the nine tools and their schemas), `page.ts` (what is
  injected into the page and keeps the `ref` map). `extension/src/control.ts` is
  its privileged half in the service worker
- `src/App.tsx` — boot state machine, drag & drop, uptime counters
- `worker/index.ts` — serves the built assets; the app itself is a static SPA

`wrangler.jsonc` deploys the build as static assets with SPA fallback.

## Tests

End-to-end, no unit tests, one command:

```bash
npm run e2e                                # Node SDK + browser app + extension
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
- `scripts/e2e/reset.mjs` — `#reset` asks for confirmation, wipes the persisted
  disk, reboots, and a file written before it is gone; the status bar has no
  buttons left
- `scripts/e2e/extension.mjs` — the built extension loads in Chrome, the
  side-panel page boots offline, runs a guest command and a local `#` command,
  fits a 380 px panel without overflowing, then **closes the panel and reopens
  it**: the screen is restored, a background job started before the close keeps
  running, input still reaches the same shell, and `#reload` boots a fresh
  machine. It also checks the shortcut command is registered, that the service
  worker's focus request lands on the terminal textarea, that the click hint
  appears, and that the guest-input path the page capture uses reaches the pty. Chrome 137+
  refuses `--load-extension`, so the test loads it with
  `Extensions.loadUnpacked` over CDP (which needs
  `--enable-unsafe-extension-debugging`)
- `scripts/e2e/mcp.mjs` — an extension page opens an `almosterm.agent` port and
  drives a real page through the tools: `initialize`, `tools/list`, `open_url` on
  a fixture served over HTTP, `snapshot` (and that a ref survives into `click`
  and `type`), a `diff` that names only what the click changed, `evaluate`, a
  JSON-RPC error for an unknown tool, and `close_tab`. It then types at the
  prompt: `#mcp tools`, `#mcp call list_tabs` and bare `#mcp`
- `scripts/e2e/mcp-guest.mjs` — the same server from inside the guest, the way
  an agent there uses it: `test -f` the two files, append a `tools/list` line to
  `/mnt/host/mcp/req`, wait with a shell loop, `cat` the answer; then a
  `tools/call` line appended after it, and the reply count proving both were
  answered. No helper binary and no fake server

The browser tests drive Chrome over CDP from Node (no Playwright); each case has
a 10 s budget. Set `CHROME_PATH` if Chrome is not in a standard location.

## Limits

Inherited from unkernel: no IPv6, no ICMP beyond the gateway, no inbound
connections (reach guest servers with `vm.connect()`, or `ssh` out), and Wisp
does not forward a guest's half-close. A browser without shared memory
(cross-origin isolation, JSPI) boots on fewer CPUs: the status bar shows what
the guest actually got.

In the Chrome extension the kernel runs inline in a dedicated worker of the
offscreen document (MV3 cannot start unkernel's kernel worker), so a busy
command keeps that worker busy while the panel stays responsive. The guest — and
its memory — stays alive after the panel is closed (that is the point); only
`#reload`, `#reset`, or unloading the extension stops it. A restored screen
carries the last 1000 rows of scrollback; the panel keeps 5000 while it is open.

Because the kernel runs in a worker, the network is a spec, and a Wisp spec has
no resolver hook: the stack answers the guest's DNS itself, with a placeholder
in `198.18.0.0/15` for every name, and DHCP advertises it as the guest's
resolver. So the guest is given public resolvers after boot instead
(`VITE_DNS_SERVERS`, default `1.1.1.1,8.8.8.8`): the query leaves as a UDP
stream through Wisp, as any client's would, and the guest sees the addresses a
name really has — which is what a fetcher that refuses a non-public answer
(such as an agent's `web_fetch`) needs. A relay that carries no UDP leaves the
guest without DNS; `VITE_DNS_SERVERS=` empty keeps the placeholders, where
names still work for TCP but only because the Wisp server resolves them at
connect time (one address per name, so round-robin and CDN fan-out are lost,
and a bad name fails at connect time rather than at lookup).

## License

MIT
