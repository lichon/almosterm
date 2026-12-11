/**
 * What the host publishes into the guest's mailbox, so an agent inside the VM
 * can speak MCP without installing anything: `/mnt/host/mcp/mcp-hostfs` is the
 * stdio server (a shell script — no compiler, no network), `mcp.json` is the
 * config an agent is given, and `SKILL.md` is the instructions for that agent.
 *
 * Written by `installHostBridge`, so all of it always matches the running
 * extension.
 */
// The skill is one file for both audiences: the repo's copy and the guest's.
import SKILL from '../../../skills/almosterm/SKILL.md?raw';

export { SKILL };

/**
 * The stdio shim. One JSON-RPC message per line in, one reply per line out, and
 * the mailbox in between: it appends the request to `req` and waits for the
 * matching `id` in `res`.
 */
export const SHIM = `#!/bin/sh
# MCP stdio server for the almosterm browser tools.
# Requests go to /mnt/host/mcp/req, replies arrive in /mnt/host/mcp/res.
REQ=/mnt/host/mcp/req
RES=/mnt/host/mcp/res

while IFS= read -r line; do
  [ -z "$line" ] && continue
  id=$(printf '%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p')
  printf '%s\\n' "$line" >> "$REQ"
  # A notification (no id) is never answered.
  [ -z "$id" ] && continue

  n=0
  while [ "$n" -lt 300 ]; do
    reply=$(grep -m1 "\\"id\\":$id," "$RES" 2>/dev/null)
    [ -z "$reply" ] && reply=$(grep -m1 "\\"id\\":$id}" "$RES" 2>/dev/null)
    if [ -n "$reply" ]; then
      printf '%s\\n' "$reply"
      break
    fi
    n=$((n + 1))
    sleep 0.1 2>/dev/null || sleep 1
  done
  if [ -z "$reply" ]; then
    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"almosterm did not answer in 30 s"}}\\n' "$id"
  fi
done
`;

/**
 * The client config, as an agent's MCP file expects it: run the shim, which is
 * executable in the mailbox and needs no install step.
 */
export const CONFIG = `{
  "mcpServers": {
    "almosterm": {
      "command": "/mnt/host/mcp/mcp-hostfs",
      "args": []
    }
  }
}
`;