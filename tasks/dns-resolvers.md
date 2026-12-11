# Fix: the guest resolves names for real (agents' fetches refused the placeholder)

An agent inside the guest (e.g. a coding agent with a `web_fetch` tool) failed
with a "non-public DNS answer" error: every name resolved to a placeholder in
`198.18.0.0/15`.

## Why

The kernel runs in a worker, so unkernel's network is a *spec*
(`{ kind: 'net', backend: { kind: 'wisp', servers } }`) and a spec has no
resolver hook. The stack therefore answers the guest's DNS itself
(`NetStack.dnsQuery` → `backend.lookup()`) with a fake address per name, and
DHCP advertises that stack (10.0.2.3) as the guest's resolver — the guest never
sends a DNS packet. Tools that guard against SSRF treat 198.18.0.0/15 as
non-public and refuse.

`wispBackend(servers, { lookup })` can resolve for real, but a function cannot
cross into the kernel worker, and the spec type has no lookup — so upstream has
nothing to pass here yet (checked 0.3.0-261211).

## Fix (probed first)

Wisp carries UDP: a DNS query to a public resolver sent by the guest is a UDP
stream the relay answers, and the guess is only ignored because the guest's
`/etc/resolv.conf` points at the stack. Probed in the guest:

- `nslookup api.github.com 1.1.1.1` → `140.82.121.5` (also 8.8.8.8, 9.9.9.9)
- `doas sh -c 'echo nameserver 1.1.1.1 > /etc/resolv.conf'` then
  `nslookup api.github.com` → `140.82.121.5`, `wget https://api.github.com/` ok
- DHCP runs once at boot (`udhcpc -q`, before the login prompt; no renewal), so
  writing the file after boot is final for the session

Plan:

- [x] `src/vm/config.ts` — `DNS_SERVERS` (`VITE_DNS_SERVERS`, default
      `1.1.1.1,8.8.8.8`, IPv4 only; empty keeps the placeholders)
- [x] `src/vm/session.ts` — after the shell answers, `exec` as root writes
      `/etc/resolv.conf`; a failure is a console note, not a boot failure
- [x] `scripts/e2e/browser-guest.mjs` — a check that the lookup of a name has no
      `198.18.` answer (needle built in the shell, so the typed command cannot
      contain it)
- [x] README + `.env.example` — the variable, and the Limits paragraph

## Review

- `npx tsc --noEmit` clean.
- `node scripts/e2e/browser-guest.mjs` 7/7: the new check reports one answer
  line and no placeholder (`dns=1/0`); HTTPS over Wisp still works, so a real
  address is fine to `connect()` as well as a name was.
- `npm run e2e` green end to end (extension 25/25, MCP 18/18, guest MCP 11/11).
  Boot time is unchanged (~1.45 s to the side-panel prompt), so the extra
  `exec` is paid after the shell is already up.
- The extension path was probed by hand (a throwaway copy of
  `extension.mjs`): `dns=0/2/1.1.1.1` — no placeholder line, two `Address`
  lines, and the file names the resolver; the inline kernel and the worker
  kernel both get it, since `exec` crosses vsock either way.
- Why after the prompt: DHCP runs once at boot (`udhcpc -i eth0 -q`, which
  quits after the lease — no renewal to fight), and the login prompt is after
  it, so this write is last. `/etc` is on the persistent overlay, so each boot
  overwrites the same file rather than appending to it.
- Relay that carries no UDP: the guest keeps working for TCP names only if the
  operators set `VITE_DNS_SERVERS=` (empty) — documented under Limits.
- Upstream follow-up: a `lookup` (a DoH URL, say) in the Wisp net spec would
  remove the guest-side file entirely and work in worker mode too; unkernel
  0.3.0-261211 has it only as a runtime option (`wispBackend(servers, { lookup })`),
  which cannot cross the worker boundary.