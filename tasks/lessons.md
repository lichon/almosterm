# Lessons

## Ask before building test scaffolding

I proposed a fake-Realtime e2e script (~150 lines: WS handshake, Phoenix-ish
frames) to prove speech with the panel closed; the answer was "no, just keep it
in the app". I had a cheaper decisive check available the whole time — watch
`Network.webSocketCreated` on each CDP target and see *which* document dials.

Rule: when a plan's verification needs new fake infrastructure, look first for
an assertion that observes the real system (which context, which request,
which target) instead of simulating it. If both cost work, say so up front and
let the user choose; don't bundle scaffolding into a plan as if it were free.
## An e2e needle must not appear in the command you typed

Four checks in `mcp-guest.mjs` passed while proving nothing: the assertion
`waitForScreen(..., 'shim-exec-ok')` was reading the *echo of the typed command*
`... && echo shim-exec-ok || echo shim-not-exec`, not its output. A terminal
screen e2e sees both.

Rule: build the needle in the shell so only the output can contain it —
`echo "mode=$(ls -l f | cut -c1-10)"` asserted on `mode=-rwx`, or
`echo "replies=$(grep -c …)"` on `replies=2`. If the literal you search for can
be typed, the check is vacuous.

## Tool names are the agent's vocabulary, not the implementation's

An agent reported "I can't open a URL via MCP" while `tab_open` sat in its tool
list: it was looking for the request's word, not the browser's. The tool was
never missing; the *label* was.

Rule: name a tool after what the caller wants to do (`open_url`, `read_page`),
put the words a request uses in the description (open, visit, browse, read,
fill in), and say in `initialize.instructions` that the capability exists at
all — a model that assumes it has no browser will not look for the tool.
