# MCP client registry — durable attribution

Date: 2026-12-10
Project: `/home/sahon/zombiebd` (`zombiecoder` 3.2.1)
Code: `lib/client-registry.js`, `api.js`, `scripts/mcp-clients-report.js`,
`scripts/mcp-clients-backfill.js`, `tests/mcp-client-registry-check.js`

## What was wrong before

`data/clients.json` kept only the live in-memory map, and `/api/mcp-clients`
answered from that map. Nothing forced the identity into the database, the
editor behind the relay was written as if it were a client, and `proxy:` was
empty because no adapter sent the header. The honest status today:

```
[LOG] [2026-12-09T18:39:07.632Z] [INFO] [SSE_CONNECTED] {"clientId":"mxgh2bg0-j5xk71","total":1}
[LOG] [2026-12-09T18:39:07.645Z] [INFO] [SSE_CONNECTED] {"clientId":"mxgh2bgd-w7tswu","total":2}
[LOG] [2026-12-09T18:39:16.277Z] [INFO] [MCP_INIT] {"client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
[LOG] [2026-12-09T18:39:16.396Z] [INFO] [MCP_TOOLS_LIST] {"client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
```

`proxy:` empty plus `client=main-sync` is the masked case: the relay declares
itself, and the editor is not transmitted. The gateway must say "unknown", not
repeat the relay name as the editor.

## Identity fields, checked against the code

- `from: socketAddress(req) || "unknown"` — `api.js:4447`; the helper also reads
  `x-forwarded-for` after the socket is gone (`api.js:4351-4365`).
- `origin: requestOrigin(req)` — `api.js:4448`; loopback is `"local"`, unix is
  `"unix"` (`api.js:4386-4389`).
- `client, client_id, client_source, agent, user_agent` come from
  `mcpIdentity.actorFields(...)` (`api.js:4442-4445`, `lib/mcp-identity.js:212-218`).
- `proxy` is `req.headers['x-mcp-proxy']` through `headerValue`
  (`api.js:4456`), which is why every adapter in `client.js` writes that header.
- `mcpSessionIdentity(req)` runs when `socketIdentity.client` is falsy
  (`api.js:4430`). The pasted note claimed the opposite; the real precedence is
  that socket fields override session fields (`api.js:4431-4441`).
- `actorFields` receives `workspaces: [CHECKOUT_ROOT, mcpWorkingDir]`
  (`api.js:4444`), so a project folder can never be promoted to a client name.

## The table

`mcp_clients`, one row per `client_id + workspace_dir`:

| Column | Meaning |
| --- | --- |
| `client_key` | `client_id + "|" + workspace_dir` (primary key) |
| `client_id`, `client_name` | what the client declared |
| `editor`, `editor_source`, `identity_confidence`, `identity_note` | the verdict: `declared`, `user_agent`, `session_log`, `relay`, `unknown` |
| `agent`, `user_agent` | the real transport identity |
| `transport`, `protocol_version` | handshake facts |
| `session_id` | the MCP session that made the call |
| `workspace_dir`, `workspace_id` | where the client works |
| `first_seen`, `last_seen`, `handshakes`, `requests`, `tools_used`, `status` | the counters |

Rules:

1. `recordHandshake` runs on every `initialize` and increments `handshakes`.
2. `touch` runs on every POST `/mcp` that carries a session id bound by an
   `initialize` on this process. Attribution comes from that session binding,
   not from the HTTP socket: one keep-alive socket can serve several clients,
   and a stale socket identity must never relabel a new handshake. An
   `initialize` itself is counted only by `recordHandshake`, so `requests`
   starts at the first real call.
3. `seed` is the backfill path: insert-only, never increments, never erases a
   known editor. `repairRelayRows` clears any older relay row whose `editor`
   column held the relay name, because `confidence=relay` and a name are
   contradictory.

## Editor attribution verdict

```
EDITOR_ATTRIBUTION=client_id=<id> editor=<editor|UNKNOWN> confidence=<...> workspace=<...>
```

- `declared` — the adapter sent `x-mcp-editor` and it matched a known profile.
- `user_agent` — the declaration/UA matched a profile (`ktor-client` => JetBrains,
  `opencode` => OpenCode).
- `session_log` — reconstructed from the durable session row during backfill.
- `relay` — the client is the main-sync relay; `editor` stays empty on purpose.
- `unknown` — nothing truthful is known.

## Live state (real, from `/api/mcp-clients`)

```
active_connections=1 total_requests=327
Mission Barisal Sync  client_source=clientInfo  editor=main-sync  last_seen=2026-12-09T18:39:16.277Z
JetBrains             client_source=clientInfo  editor=jetbrains  last_seen=2026-12-09T14:36:12.408Z
zombiecoder           client_source=clientInfo  editor=""         last_seen=2026-12-09T18:25:10.866Z
OpenCode              client_source=clientInfo  editor=opencode   last_seen=2026-12-09T17:49:47.952Z
```

So the answer to "which editor am I in right now" is not a guess: the active
connection is the `main-sync` relay, and the relay does not carry the editor.
The last self-identified editor connections are OpenCode (17:49) and JetBrains
(14:36), both in `/home/sahon/zombiebd`.

## Live gateway evidence (2026-12-10)

Log 1, the 18:39 connection that exposed the empty `proxy` column:

```
[LOG] [2026-12-09T18:39:06.889Z] [INFO] [INSTRUCTIONS_DOWNLOADED] {"path":"/home/sahon/zombiebd/skills/_instructions.md"}
[LOG] [2026-12-09T18:39:06.890Z] [INFO] [GIT_DOWNLOAD_DONE] {}
[LOG] [2026-12-09T18:39:06.942Z] [INFO] [REQUEST] {"method":"GET","url":"/health","status":200,"elapsed":1}
[LOG] [2026-12-09T18:39:07.632Z] [INFO] [SSE_CONNECTED] {"clientId":"mxgh2bg0-j5xk71","total":1}
[LOG] [2026-12-09T18:39:07.645Z] [INFO] [SSE_CONNECTED] {"clientId":"mxgh2bgd-w7tswu","total":2}
[LOG] [2026-12-09T18:39:16.277Z] [INFO] [MCP_INIT] {"client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
[LOG] [2026-12-09T18:39:16.396Z] [INFO] [MCP_TOOLS_LIST] {"count":101,"from":"127.0.0.1","origin":"local","client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","proxy":""}
```

Log 2, the 19:04 reconnect after the operator restarted the gateway:

```
[LOG] [2026-12-09T19:04:18.502Z] [INFO] [MCP_CLIENT_REPLACED] {"name":"Mission Barisal Sync","previous":"zc-49cd8258226bbd4c18113","current":"zc-7a622827ddc268f7468ca","preserved":{"tools_used":0,"working_dir":"/home/sahon/zombiebd"}}
[LOG] [2026-12-09T19:04:18.504Z] [INFO] [MCP_CLIENT_CONNECTED] {"name":"Mission Barisal Sync","anonymous":false,"has_roots":false,"has_workspace":true,"source":"cwd"}
[LOG] [2026-12-09T19:04:18.504Z] [INFO] [SSOT_LOADED] {"path":"/home/sahon/zombiebd/.zombie/SSOT.md","length":71048,"cached":true}
[LOG] [2026-12-09T19:04:18.516Z] [INFO] [MCP_TOOLS_LIST] {"count":101,"client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
```

### Restart by the agent

`GATEWAY_RESTARTED_BY_AGENT` — proof file `/tmp/opencode/zc-restart-proof.txt`:

```
RESTART_OK old=350883 new=354463 health=200 at=2026-12-10T01:14:25+06:00
```

The restart runs `scripts/rebuild-restart.sh` semantics by hand for the
`start.js --start-all -s` launcher: stop the old launcher, let `start.js`
rebuild `dist` from source, start detached, wait for `/health` 200, record the
new PID. The old launcher was 350883; the new one is 354463.

### Live connect, close, reconnect (`tests/mcp-client-live-check.js`)

Run against the real gateway on `127.0.0.1:5050` and the real
`data/models.db`, with a throwaway editor client named `Windsurf Live Verify`:

```
LIVE_GATEWAY_HEALTHY
LIVE_CONNECT_ACCEPTED
LIVE_CONNECT_STORED
LIVE_CONNECT_PERSISTED
LIVE_CLOSE_ACCEPTED
LIVE_CLOSE_PERSISTED
LIVE_RECONNECT_ACCEPTED
LIVE_RECONNECT_ACTIVE
LIVE_ADMIN_DB_VIEW
LIVE_CLEANUP_CLOSED
LIVE_CONNECT_DISCONNECT_OK
```

What each step proves, not assumes:

1. `initialize` answers 200 with `mcp-session-id`; the row is served by
   `/api/mcp-clients` with `editor=windsurf`, `confidence=user_agent`,
   `workspace_dir=/home/sahon/zombiebd`, and it exists in SQLite.
2. `DELETE /mcp` answers 204; the same session's row turns `status=closed` in
   the API and in SQLite, and `identity_summary.active` returns to the baseline
   (the relay remains active).
3. A second `initialize` issues a different session id; the row turns
   `status=active`, and the active count becomes baseline + 1.
4. `/api/admin/mcp-connections` returns the same row in `db_clients`, so the
   admin panel can render stored connections, not only the live map.
5. The throwaway session is deleted at the end; the row stays as closed
   history instead of being erased.

`LIVE_CONNECT_DISCONNECT_OK` is the marker the contract records.

## Limits

- `END_TO_END_TESTED`: the lifecycle above runs against the live gateway, not
  an isolated build.
- `UNVERIFIED`: a real editor sending `x-mcp-editor` through the relay. Until
  the relay forwards it, the verdict stays `relay`, which is the truthful answer.
- JetBrains: AI Assistant speaks Streamable HTTP from 2025.1 onward; custom
  request headers are still undocumented, so identity there relies on the Ktor
  User-Agent. The 2025.1 claim is the operator's statement and was not re-read
  from the official page in this session, so it stays `UNVERIFIED`.
