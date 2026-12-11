---
name: almosterm
description: Drive the Chrome browser almosterm is attached to — open URLs, read a page as text with stable refs, click and type — through the almosterm MCP server. Use when a task needs the live page in the user's own browser (JS-rendered, logged in, or with controls to operate) instead of fetched HTML.
license: MIT
metadata:
  server: almosterm
  tools: list_tabs, open_url, open_extension_page, close_tab, navigate, snapshot, click, type, evaluate
---

# almosterm: the browser in front of the user

The `almosterm` MCP server drives the Chrome the user is working in. It is not a
web fetcher: `open_url` puts a real page in a real tab, with the user's cookies,
sessions and logins, and runs its JavaScript.

## When to use it

Use these tools when the page must **render**, must be **logged in**, or must be
**operated**:

- "open X", "check Y", "what does Z say", "log in to…", "fill in the form on…"
- a page that is client-rendered, behind a login, or whose content depends on
  scripts, redirects or cookies
- anything where you must click, type, or navigate the user's own tabs

Prefer a plain HTTP fetch (or your own `fetch`/`curl` capability) when the content
is static, public, and needs no interaction — it is faster and leaves the browser
alone. Never claim "I cannot open a URL": you can, with `open_url`.

## The loop

1. `list_tabs` — see what is already open. Reuse a tab (`navigate`) instead of
   piling up new ones.
2. `open_url {url}` — new tab, waits for load; returns the tab id, final URL and
   title.
3. `snapshot {tabId}` — the page as indented `role "name" [ref=N]` lines: text,
   links, buttons, form fields and their values. This is how you read a page; no
   screenshot exists.
4. `click {tabId, ref}` or `type {tabId, ref, text, submit?}` — act on a ref.
5. `snapshot {tabId, diff: true}` — only the lines that changed since the last
   snapshot of that tab. Cheaper than re-reading a big page.

Close what you opened (`close_tab`) when you are done, unless the user wants the
page. Leave the user's own tabs alone.

## The extension itself

`open_extension_page` opens almosterm's own page in Chrome
(`chrome://extensions/?id=…`) in a new tab: permissions, site access, the
keyboard shortcut, errors and options. Use it when asked to configure, manage,
inspect, reload or remove the almosterm extension. Chrome owns that page, so it
cannot be read with `snapshot` — open it for the user and say where it is.

## Refs and snapshots

- A ref belongs to one document state. After a navigation you need a new
  snapshot. A ref that is gone fails loudly — `ref N is gone; take a new
  snapshot` — so re-snapshot rather than guessing.
- Within a session a ref keeps its number across snapshots, which is what makes
  `diff: true` readable: unchanged lines keep their refs.
- `snapshot` on a huge page is truncated (it says so); narrow it by working
  through the page in steps (click into a section, then snapshot again) rather
  than asking for everything at once.

## Acting on a page

- **Prefer `click` over calling a button's handler with `evaluate`.** A click is
  what a user does; it triggers the real handlers, navigation and validation.
- **Forms**: `type` replaces the field's value and fires the events a framework
  listens for. `submit: true` submits the form — use it for search boxes. Read
  the result with a snapshot.
- **`evaluate` is the escape hatch**, not the tool of choice: it runs in the
  page's own world, so a strict Content-Security-Policy can refuse it, and it
  cannot see the isolated world's refs. Use it for a value the tree does not
  carry (`document.title`, a computed style, `localStorage`), not for clicking.
- **Never** paste credentials or personal data you were not asked to use, and do
  not submit payments, deletions or messages without an explicit instruction.

## Errors, and what they mean

| Message | Meaning |
| --- | --- |
| `no tool named …` | You are on an old session: the server was renamed or restarted. Re-run `tools/list`. |
| `ref N is gone` | The document changed. Take a new snapshot. |
| `the extension may not script this tab` | `chrome://`, the Web Store, other extensions' pages. Navigate elsewhere. |
| `the page's Content-Security-Policy refused evaluation` | `evaluate` is blocked here; use snapshot/click/type. |
| `the page's Trusted Types policy refused evaluation` | The page forbids the policy `evaluate` needs to build a script; use snapshot/click/type. |
| `the browser tools did not answer in …` | The extension is not running, or its service worker is stuck. Ask the user to open the almosterm panel. |
| transport error from your client | The MCP server is not connected at all — that is configuration, not the page. |

## Where this runs

- **In the user's terminal:** `#mcp tools`, `#mcp call <tool> [json]`,
  `#mcp {"method":"…","params":{…}}`.
- **Inside the almosterm guest (a Linux VM):** the host publishes a mailbox at
  `/mnt/host/mcp` — `mcp-hostfs` is a stdio MCP server for exactly these tools,
  and `mcp.json` is the client config that names it. Read `/mnt/host/mcp/SKILL.md`
  (this file) from inside the guest.
- **From an extension page:** connect a port named `almosterm.agent` and speak
  JSON-RPC on it.

## Limits

No screenshots, no trusted OS-level input events (clicks are DOM `click()`), no
file-picker dialogs, no network interception, and iframes are not traversed.
Those need the `chrome.debugger` tier, which is opt-in and off by default.