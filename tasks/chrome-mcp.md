# Feature: an MCP server in the offscreen guest host, with three front-ends

Problem: the guest is a real Linux box with network and a persistent disk, but
it cannot see the browser it runs in. An agent inside it (or a phone in the
room) can run shell commands and nothing else — it cannot open a tab, read a
page or click.

Goal: one MCP server that lives in the offscreen document (the only context
that never dies) and exposes a small, text-first set of browser tools. It is
reachable from three front-ends, added in this order:

1. **Extension pages** over `chrome.runtime` — the panel today, any page later.
2. **The guest**, over unkernel's host commands (`kwcmd`/vsock) — an agent in
   the VM gets MCP on stdio with no networking at all.
3. **The room**, over a dedicated Realtime channel — a phone can drive the
   browser, gated by a token and a tool allow-list.

Privileged work stays in the service worker: offscreen documents get
`chrome.runtime` only, so `chrome.tabs` / `chrome.scripting` are a message
away, in a worker that is woken by the message and then allowed to die.

Non-goals: no `chrome.debugger` in this pass (tier B: real input events, canvas
apps, file pickers, network capture). No CDP escape hatch. No loopback WebSocket
front-end yet — it is the same core plus a socket, and nothing here blocks it.

## Design

### Component map

```
                      ┌─ `almosterm.agent` port   ← panel / extension pages   (step 1)
offscreen doc         │
 ┌──────────────┐     ├─ kwcmd host command        ← guest agent             (step 2)
 │ mcp/core.ts  │─────┤
 │ mcp/tools.ts │     └─ `room:<name>:mcp` frames  ← phone / bark            (step 3)
 └──────┬───────┘
        │ chrome.runtime.sendMessage({type:'control.call', id, method, args})
        ▼
 service worker (`control.ts`)  ── chrome.tabs / scripting
```

### The core is transport-agnostic

`mcp/core.ts` speaks JSON-RPC 2.0 and knows four methods — `initialize`,
`tools/list`, `tools/call`, `ping` — plus `notifications/cancelled`. It owns
the tool registry and a `Map<sid, Session>`; a session is created by a front-end
and holds the tool allow-list for that transport.

Hand-rolled rather than `@modelcontextprotocol/sdk`: the SDK adds zod and its
stdio/HTTP transports to an MV3 bundle for four methods, and `chrome.d.ts` shows
this build already prefers hand-written surfaces. `initialize` echoes the
client's `protocolVersion` when it is one of `2024-11-05`, `2025-03-26`,
`2025-06-18`, and reports the newest otherwise.

### Front-end 1 — extension pages (a `Port`)

`chrome.runtime.connect({name:'almosterm.agent'})`, one JSON-RPC line per
`postMessage`. A port is right here because a page can hold it open and the
lifecycle is explicit (`onDisconnect` closes the session). The panel uses it in
`#mcp` reporting, the e2e uses it as the client.

### Front-end 2 — the guest (host commands)

`CreateKernelOptions.commands` is an MCP transport:
`HostCommandContext` hands the handler the guest process's `stdin`
(`ReadableStream`), `stdout`/`stderr` (`WritableStream`), `env`, `cwd` and an
`AbortSignal`. A guest process named `mcp-chrome` therefore *is* an MCP stdio
server for its lifetime; the handler pipes lines both ways and exits on EOF.

```ts
// kernel-worker.ts
commands: {
  'mcp-chrome': (ctx) => serveStdio(ctx),   // mcp/serve.ts: pipe ctx.stdin ↔ ctx.stdout
}
```

The handler runs in the kernel **worker**, the offscreen document is another
thread, so each `tools/call` makes one `postMessage` round trip before it
reaches `mcp/core.ts`. Payloads above ~32 KiB (screenshots) do not go through
stdio: they land in `/mnt/host/` (the `MemoryFs` `bootGuest` already mounts) and
the tool returns the path.

`commands` is a record of **functions**, so it cannot cross `postMessage`: the
handler is built *inside* `kernel-worker.ts`, the thread that calls
`createKernel`. Only plain `{id, request}` / `{id, response}` messages cross to
the offscreen document. This is a correction to the first draft of this plan,
which had the offscreen doc supply the handler.

### Front-end 3 — the room

A separate channel, `room:<room>:mcp` (`channelId` grows a topic), so the bark
clients and the toast/`#` path never see tool traffic:

```jsonc
// caller → host
{ "type": "mcp", "sid": "…", "id": 7, "method": "tools/call",
  "params": { "name": "navigate", "arguments": { "url": "https://…" } },
  "auth": "…" }
// host → caller
{ "type": "mcp.result", "sid": "…", "id": 7, "result": { "content": [ … ] } }
```

`RoomSession` grows `sendFrame(payload, event)` and a raw `onFrame` handler
(today `send()` only broadcasts text and `receive()` flattens every frame to
text). Frames from `SENDER` are dropped, as `#` commands already are. This
transport gets the narrow allow-list and never `evaluate`.

### Tools (tier A only)

| Tool | Arguments | Returns |
|---|---|---|
| `list_tabs` | — | `id, title, url, active` per tab |
| `open_url` | `url`, `active?` | the new tab id |
| `close_tab` | `tabId` | — |
| `navigate` | `tabId`, `url`, `wait?` | final url, title |
| `snapshot` | `tabId`, `sinceRef?` | AX tree as indented text, one `ref` per node; a diff when `sinceRef` is given |
| `click` | `tabId`, `ref` | what changed (a fresh snapshot diff) |
| `type` | `tabId`, `ref`, `text`, `submit?` | what changed |
| `screenshot` | `tabId`, `full?` | `{path: '/mnt/host/shot-<id>.png'}` |
| `evaluate` | `tabId`, `expression` | the value, JSON-encoded; flagged unsafe, refused over the room |

Every tool returns `content: [{type:'text', …}]`. `ref`s are minted by the
snapshot from a stable element descriptor (tag + accessible name + index among
siblings) so they survive a re-render; `click`/`type` re-resolve the ref before
acting and fail loudly when it is gone.

### The SW executor (tier A)

`extension/src/control.ts`, driven by `chrome.runtime.sendMessage` — a message
wakes the worker, a `Port` would leave a dead handle behind:

```ts
{ type: 'control.call', id, method: 'tabs.list' | 'tabs.create' | 'tabs.remove',
  args }                                  // → { ok: true, value } | { ok: false, error }
```

`scripting.executeScript` runs the DOM half (snapshot, click, type, evaluate)
as an injected self-contained function on the target tab, returning JSON. That
is the same shape `startCapture()` in `sw.js` already uses.

## Changes

- [x] `extension/src/mcp/core.ts` — JSON-RPC dispatch, sessions, allow-lists, cancellation
- [x] `extension/src/mcp/tools.ts` — the eight tools' schemas and handlers
- [x] `extension/src/mcp/page.ts` — the injected function that snapshots/clicks/types/evals in a page (self-contained, no imports)
- [x] `extension/src/mcp/host-fs.ts` — MCP over `/mnt/host`: `req` polled, `res` a computed file (see "Step 2, as built")
- [x] `extension/src/control.ts` — the SW executor (`chrome.runtime.onMessage` → tabs/scripting)
- [x] `extension/src/sw.ts` — the old `public/sw.js`, now built by Vite so it can `installControl()` (the manifest declares a module worker)
- [x] `extension/src/offscreen.ts` — `almosterm.agent` port → one `McpSession` each; the worker relay and the room front-end are steps 2 and 3
- [x] `extension/src/chrome.d.ts` — `tabs`, `scripting`, `sidePanel`, `offscreen`, `windows`, `commands` as used
- [x] `src/vm/session.ts` — `GuestHost.watchHost` hands the `/mnt/host` `MemoryFs` to whoever boots in the same thread
- [x] `extension/src/kernel-worker.ts` — installs the file bridge at boot and relays `mcp.request` / `mcp.reply` to the offscreen document
- [x] `src/room/commands.ts`  ← step 3 — `roomUrl`: a frame that is only an `http(s)` URL is a request to open it
- [ ] `src/room/settings.ts`  ← step 3 — `channelId(room, topic?)` (not needed: no separate `mcp` channel)
- [ ] `src/room/session.ts`  ← step 3 — `sendFrame`, raw `onFrame`, an `mcp` event (not needed, see below)
- [x] `src/vm/localCommands.ts` — `#mcp [call|tools|<json>]`: a real client of the server (`src/vm/agent.ts` is the seam, `ownAgent()`); the web build says where the tools live
- [x] `README.md` — the browser tools for step 1, the `<all_urls>` cost, and what the later transports will add
- [ ] `tasks/lessons.md` — only if this teaches something

## Spike (done, `tmp/spike-commands.mjs`, 11/11)

Booted the real `public/distros/alpine.erofs` under Node with a
`commands: {'mcp-chrome': handler}` and measured what the plan depends on:

- `kwbox` **is** in the image (`/usr/bin/kwbox`, `alpine-3.24.4-aa1e8647561e5a49`)
  — so `commands` is the transport; `fetchRoutes` is not needed.
- `exec('mcp-chrome', args, {input})` reaches the handler with its `args`, `cwd`,
  `uid`, `env`; `ctx.stdout` reaches the guest and `ctx.stdin` arrives in order;
  EOF ends the process cleanly and the returned `0` is the exit status.
- A long-lived session (one process, many requests, `pong a,pong b,pong c`)
  keeps order — which is what an MCP stdio session needs.
- A **pty** reaches it too: typing `mcp-chrome` at the guest prompt and then a
  line gets the handler's answer on screen. The interactive path works, so the
  planned e2e can drive it exactly as `browser-guest.mjs` drives the shell.
- Latency: worst of 10 round trips **14 ms** in Node; the browser adds the
  worker→offscreen→SW hops, so budget ~15–80 ms per tool call. The room
  front-end is 200–500 ms by comparison.
- Boot with a distro image: **57 ms** in Node (the browser's cost is the image
  read, not the command link).

## Security

- The room front-end requires a shared token (`#config mcp-token`) and a
  tool allow-list; `evaluate` is refused there. Anyone in a room can already
  run shell commands in the guest — browser control over the same channel would
  reach the user's logged-in tabs, which is a different blast radius.
- The guest front-end is the guest: an agent in the VM is trusted to the same
  degree as a `#` command from the room. It gets the full tier-A list.
- Tools act on tabs the extension opened (`open_url`) or the user's active tab;
  no tool takes arbitrary JS from a transport that is not the local extension.
- `#mcp` and the status bar say when a session is live, in the same voice as
  `room:alerts (error)`.

## Verification

- [x] `npm run typecheck`
- [x] `npm run e2e` — every existing script still passes
- [x] `scripts/e2e/mcp.mjs` (new, <10 s): load the built extension, connect the
      `almosterm.agent` port from a test page, call `open_url` + `navigate` on a
      `data:` URL, assert `snapshot` text contains a known string, `click` a
      button and assert the diff, `evaluate` `1+1` → `2`
- [ ] `scripts/e2e/mcp-guest.mjs` (new, <10 s): in the guest's pty run
      `mcp-chrome < /dev/null` and assert the JSON-RPC error proves the channel;
      then a real `printf '…initialize…\n' | mcp-chrome` and assert the result
      frame — no fakes, the same pty driver `browser-guest.mjs` uses
- [ ] `scripts/e2e/mcp-room.mjs` — dropped unless the room front-end cannot be
      proven otherwise; the socket-attribution lesson in `tasks/lessons.md`
      applies (assert *which* context sends the frame, not a fake server)

## Open questions

- Should the panel front-end be a port at all, given `#mcp` could call the core
  in-process (same document)? A port is closer to what a second page would use,
  and it keeps one code path — but it is a hop for no benefit today. Keeping the
  port for the e2e's sake only is a smell; decide when the first page exists.
- `snapshot` diffs pruned to the changed subtree, or whole-tree with `sinceRef`
  returning only added/removed lines? Start with the latter, measure.
- Does `kwcmd` survive an agent that spawns `mcp-chrome` once per tool call
  instead of holding it open? One long-lived process is what the handler
  assumes; a client that calls `tools/list` in a fresh process each time still
  works (stateless per process) but re-runs `initialize`.
## Review (step 1)

What landed: an MCP server in the offscreen document and eight tools that drive
the browser, reachable from any extension page over one port. Two commits'
worth of code — `extension/src/mcp/{core,tools,page}.ts`,
`extension/src/control.ts`, the agent port in `offscreen.ts` — plus the
service worker leaving `public/sw.js` for a Vite-built `src/sw.ts`, because it
now imports `control.ts` and a classic worker cannot.

- `core.ts` is transport-agnostic by construction: it takes a `send` and a
  `Control`, so step 2 and step 3 add pipes, not protocol code.
- `control.ts` is the only place that touches `chrome.tabs`/`chrome.scripting`;
  each call is one `sendMessage`, which wakes the worker, and the tab poll
  (`settle`) keeps it alive while a navigation finishes.
- `page.ts` is one function because `executeScript` serializes its source. The
  build minifies it but does not hoist anything out of it (verified on the
  emitted `sw.js`: every DOM identifier it uses occurs only inside it).
- Refs had to be stable, not reminted: with a fresh ref per snapshot, every
  `diff` reported the whole page as gone and re-added. A `WeakMap<Element, ref>`
  fixed it, and the e2e now asserts the diff is exactly
  `- text "count 0"` / `+ text "count 1"`.
- `evaluate` runs in the page's `MAIN` world, so a page CSP can refuse it — the
  isolated world has no `unsafe-eval` under MV3. The error says which.

Verified: `npm run typecheck`, `npm run e2e` (11/11, 5/5, 5/5, 25/25 for the
scripts that report counts, no FAIL lines), and the new
`scripts/e2e/mcp.mjs` **13/13** — a real HTTP fixture page driven through
`open_url` → `snapshot` → `click` → `diff` → `type` → `evaluate` → `close_tab`
by an extension page holding an `almosterm.agent` port.

Decided while building, against the plan:

- **`<all_urls>` + `tabs` are in the manifest.** Tier A is pointless if it
  cannot script the page in front of the user, and `activeTab` is revoked on
  navigation. The alternative — `optional_host_permissions` and a `#grant`
  command — is the polite version; it needs a permission prompt (and a way to
  test one) and is not worth blocking step 2 on.
- **`screenshot` is not among the tools.** `captureVisibleTab` needs the tab to
  be active and is a different permission story; the AX tree carries what an
  agent needs, and the picture is for humans. Revisit with tier B.
- **`snapshot` takes `diff: true`, not `sinceRef`.** The session already caches
  the last tree per tab, so the caller names nothing and the server compares.

## `#mcp` (added after step 1)

The server was only reachable from an extension page's console, which is not a
way to use it. `#mcp` makes the terminal a client:

- `#mcp tools` — `tools/list`, printed as names.
- `#mcp call <tool> [json]` — `tools/call`; the tool's text is printed, not the
  envelope.
- `#mcp {"method":…,"params":{…}}` — any request; the id is ours.
- `#mcp` — usage.

The seam is `src/vm/agent.ts` (`AgentClient`), exported as `ownAgent()` from
both transport modules, exactly like `ownRoom`: the extension's opens an
`almosterm.agent` port lazily and correlates replies by id (10 s timeout, a
disconnect fails whatever was in flight); the page's returns null, and `#mcp`
prints `the browser tools ship with the Chrome extension` instead of failing.

Verified: `scripts/e2e/mcp.mjs` types `#mcp tools`, `#mcp call list_tabs` and
`#mcp` at the panel's prompt (**16/16**, 6.1 s), and
`scripts/e2e/local-config.mjs` checks the web build's answer (**27/27**).

One thing to know when writing these tests: the panel is 46 columns, so a
`list_tabs` row wraps and a substring search over the screen fails across the
break. Flatten whitespace before matching.

## Step 2, as built: `/mnt/host`, not `commands`

The spike proved `CreateKernelOptions.commands` works (11/11, 14 ms round trips),
but the transport that landed is the file one, because `printf … >> req` and
`cat res` need no helper binary inside the guest and no new plumbing through
`bootGuest`: `MemoryFs` is already mounted at `/mnt/host` and the kernel worker
already owns it.

`commands` stays on the table as the *fast* path (14 ms vs the file poll's
200 ms) if an agent ever needs request/response at that rate — the spike script
`tmp/spike-commands.mjs` is the recipe, and the `mcp-chrome` handler only needs
`ctx.stdin`/`ctx.stdout` piped into a `McpSession`.

What the file transport cost, learned the hard way:

- **`MemoryFs.onChange` cannot be trusted for a request hand-off.** The event
  fires for the guest's write, but before its bytes are readable, so the first
  request is silently dropped (the second one then processes both). `req` is now
  polled every 200 ms with an incremental offset — in-memory, and it also covers
  `>` truncation and a rewritten file.
- **The guest caches what it reads, so a file written after a read stays
  stale.** A reply file the client `cat`s while it is empty returns nothing
  forever, even after it is 2.6 kB long and `wc -c` agrees. `MemoryFs` has the
  documented answer: a *computed* file (`writeFile(path, () => text)`, evaluated
  once per open, never cached). `res` is written that way once; replies are just
  appended to a string.
- **Two `type()` calls back to back in an e2e drop keystrokes**: the tty keeps
  the bytes typed while the shell is still starting the previous line, so
  `printf …` came out as `printf …fo`. Each typed command now settles 250 ms, and
  a multi-step check is sent as one shell line.
- `sleep 0.1` was the other trap: the reply arrives in ~200 ms, so a loop that
  gave up instantly (because fractional sleep did not do what the loop assumed)
  was indistinguishable from "the bridge is broken". `sleep 1` with a bounded
  counter is the honest wait.

## The shim (what makes step 2 usable by an agent)

`printf … >> /mnt/host/mcp/req` is a transport, not an MCP server: a real agent
wants stdio. So the host publishes, into the same mailbox, at every boot:

- `/mnt/host/mcp/mcp-hostfs` — a POSIX `sh` script (mode 755, runs straight off
  the mount: the guest's `/mnt/host` is executable). `while read` a line, append
  it to `req`, poll `res` for the same `id`, print the reply; no answer in 30 s
  becomes a `-32000` error so the client is never stuck. Notifications (no `id`)
  pass through without waiting. `sleep 0.1 2>/dev/null || sleep 1` keeps it
  working whether or not the busybox has fractional sleep.
- `/mnt/host/mcp/mcp.json` — the client config naming it, so an agent's setup is
  one `"command": "/mnt/host/mcp/mcp-hostfs"` and nothing else.

Both come from `extension/src/mcp/shim.ts`, written by `installHostBridge`, so
they always match the running extension and survive a guest reload for free.

Verified in `scripts/e2e/mcp-guest.mjs` (**10/10**): the shim is `-rwxr-xr-x`,
`printf … | /mnt/host/mcp/mcp-hostfs` answers `{"jsonrpc":"2.0","id":11,"result":…}`,
and `mcp.json` names the server.

### Asserting on a terminal screen without lying to yourself

The e2e echoes every typed command, so a needle that appears in the command
passes whether or not anything ran. Two checks here were false positives until
the needles were built by the shell instead: `echo "files=$(…)"` and
`echo "mode=$(…)"`, asserted on `files=4` and `mode=-rwx…` — text that cannot
occur in the typed line because only the *output* joins the label to the value.

## Naming (after an agent could not find "open a URL")

An agent given the guest's shim said it could not open a URL — the tools were
there, but `tab_open` reads like an internal command, and nothing told the model
it had a browser at all. Three changes, all of them about the model's side of
the protocol:

- **Names are intents**: `tab_open` → `open_url`, `tabs_list` → `list_tabs`,
  `tab_close` → `close_tab`. `navigate`, `snapshot`, `click`, `type` and
  `evaluate` stayed (they already read as verbs, and `snapshot` is what the
  instructions teach).
- **Every tool has a `title` and a description that repeats the words a request
  uses** — open, visit, browse, navigate, read, click, fill in — and says whose
  browser it is ("a real tab in the user's Chrome, so their cookies, sessions and
  logins apply"). `title` rides along in `tools/list`.
- **`initialize.instructions` states the capability first**: you can drive the
  user's Chrome; `open_url` loads the live page in a real tab, so prefer it (and
  `snapshot`) over fetching HTML whenever the page must render, needs the
  session, or has controls to operate. That sentence is what was missing: the
  agent's own default is "I have no browser".

`scripts/e2e/mcp.mjs` now asserts all three (18 checks): the instructions
mention `open_url`, the names are the intent-verbs, and every tool carries a
title and a real description.

## Step 3, as built: URLs from the room, not an `mcp` channel

The room wanted one thing from the browser tools, not a transport for all of
them: a frame whose text is *only* an `http(s)` URL opens that page in a real
tab, so a link pasted from a phone lands where the logins are. So step 3 landed
narrower than the plan:

- `src/room/commands.ts` grew `roomUrl(message)`: first line only, no whitespace,
  `http:`/`https:` only, our own `SENDER` dropped (same guard as `#` lines). A
  sentence that happens to contain a link is still just a message.
- `extension/src/offscreen.ts` keeps a third `McpSession` (`label: 'room'`)
  whose `allow` is `['open_url']` and whose `send` only logs an error — there is
  no caller to answer, the tab opening is the reply. It is closed when the room
  is left, and it needs no kernel: a URL opens with the guest stopped.
- No `room:<name>:mcp` channel, no token, no frame shapes: an agent driving the
  browser from a phone is not what this pass asked for, and a broadcast that can
  call only `open_url` cannot read or click in the user's tabs either.

Verified: `npm run typecheck`; `scripts/e2e/room-commands.mjs` (**16/16**,
5 new checks on `roomUrl`: normalization, prose, bare host, `javascript:`, our
own frame, multi-line); `npm run e2e:extension` (25/25, 18/18, 11/11) — the
offscreen document still serves the agent and the guest with the room session
in it.

Not covered: the wiring from a *live* room frame to `open_url` needs a Supabase
project, so the socket path is untested end to end (as in `room-commands.mjs`,
which drives the pure classifier and then the real guest). The MCP half of the
path is the one `mcp.mjs` already proves.
