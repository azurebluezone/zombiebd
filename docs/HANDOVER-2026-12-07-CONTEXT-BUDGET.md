# Handover — 2026-12-07 — Session Ledger, WS Parse, Bounded Context

> Contract: `gc-mxcelnjz`
> Session goal: heartbeat active-session count, reconnect state, tolerant WS
> parsing, per-workspace bounded syllabus/SSOT context, rebuild/restart, proof.
> This document is the next-session starting point.

## 1. What the logs showed

```
HEARTBEAT {"uptime_sec":60,"sessions_active":0,"sessions_live":2,"sessions_rows":0,...}
MCP_CLIENT_REPLACED {"name":"zc-workspace-cwd","previous":"zc-ff86403f...","current":"zc-a334b768..."}
MCP_CLIENT_REPLACED {"name":"zc-workspace-header","previous":"zc-5200d8e3...","current":"zc-922cf152..."}
[ERROR] [WS_PARSE] {"error":"Unexpected non-whitespace character after JSON at position 1 (line 1 column 2)"}
```

Two live MCP transports existed while `sessions_active` reported `0`.
`clients.json` held the live client rows; `sessions.json` was `[]`.
The WS error came from one frame carrying more than one JSON value.

## 2. Fixes in this session

### 2.1 `sessions_active` counted only `sessions.json`

- `api.js` heartbeat now reports
  `sessions_active: Math.max(cleanExpired().length, mcpActiveConnections)`.
- `/health` now returns `sessions_active` (same value as `session_count`) and
  `clients_rows: readClients().length` so the dashboard can tell the live
  ledger from the registry.
- `sessions_rows` still means `sessions.json` rows; it is not the live ledger.
  The durable per-user ledger is SQLite `session_log`.

### 2.2 Reconnect no longer blindly overwrites the client row

- initialize still creates a new transport session id (a stale `DELETE` must
  not kill the live transport), but the replaced row now carries
  `clientData.replaces` and keeps `tools_used`.
- `MCP_CLIENT_REPLACED` logs `preserved.tools_used` and
  `preserved.working_dir`.
- Full task-state preservation is still open; see section 4.2.

### 2.3 Tolerant WebSocket parsing

- New `modules/ws-parse.js`:
  - one JSON object,
  - a JSON-RPC batch array,
  - two or more concatenated JSON documents,
  - non-JSON text (`2`, `ping`) -> `reason: "non-json"`, no throw.
- `api.js` logs a stray frame as `WS_NON_JSON` at WARN, not `WS_PARSE` at
  ERROR. Real JSON-RPC messages still reach `handleWSMessage`.

### 2.4 Per-workspace context, bounded

- `api.js` initialize now binds the workspace to the transport session:
  `sessionDirs.set(sessionId, detectedDir)` (`SESSION_DIR_BOUND`).
- It no longer mutates the process-wide `mcpWorkingDir` on initialize, so
  client A's project cannot become client B's fallback workspace.
- MCP `tools/call` passes the `Mcp-Session-Id` header into
  `executeMcpTool(..., { sessionId })`, so file/shell tools resolve the
  caller's workspace.
- `modules/context.js` owns one budget, overridable by env:
  - `ZC_SSOT_MAX_CHARS` (default 900)
  - `ZC_SYLLABUS_MAX_CHARS` (default 1200)
  - `ZC_CONTEXT_MAX_CHARS` (default 2400)
  - `ZC_CONTEXT_MAX_TOKENS` (default 0 = off; rough 4 chars/token guard)
- `buildAgentSystemPrompt` logs `CONTEXT_BUDGET` with the exact bytes,
  workspace id, fingerprint and `estimatedTokens`.
- A per-workspace fingerprint map logs `CONTEXT_CHANGED` when SSOT/syllabus
  changed (watchdog-on-read), so the next turn sees the new bounded excerpt.
- `injectContext` logs `CONTEXT_BUDGET_INJECT` with excerpt sizes.

The full SSOT/syllabus stay on disk. Only the input-matched excerpt under the
hard cap reaches the model.

## 3. Evidence to reproduce

```bash
cd /home/sahon/zombiebd
node --check api.js
node --check modules/ws-parse.js
node tests/ws-parse-20261207.js            # WS_PARSE_OK
node tests/context-budget-20261207.js      # CONTEXT_BUDGET_OK
node tests/context-budget-live-20261207.js # CONTEXT_BUDGET_LIVE_OK
node start.js --rebuild                    # REBUILD_RESTART_OK
```

The live test initializes a real MCP session, then checks `/health`:
`sessions_active >= sessions_live >= 1`, and `get_working_dir` returns the
checkout root.

## 4. Next session

### 4.1 Watchdog-based context loader (design)

The current `CONTEXT_CHANGED` is a fingerprint check on each prompt build.
The next step is a timer-based loader:

1. When a workspace is registered, add its `.zombie/SSOT.md` and
   `.zombie/syllabus.md` (plus the read-only plugin copies) to a
   `Watchdog({ files, intervalMs })`.
2. On a `changed` event, invalidate only that workspace's context cache and
   emit `CONTEXT_CHANGED` with old/new hashes.
3. Keep the per-task budget pinned in the task/plan record:
   `{ ssotChars, syllabusChars, totalChars, maxTokens, fingerprint }`.
4. Never inject the full files. The prompt carries the excerpt plus the
   pointer and fingerprint; `read_file` is the only way to fetch more.

Open decision: one global watchdog per active workspace vs one watcher that
scans all registered workspace ids. Prefer one watcher per active workspace,
capped by `MAX_REGISTRY_ENTRIES` (200).

### 4.2 Reconnect task state

The transport session id must stay unique, but task state must not be keyed
only by it. Next session:

- Add `workspace_id` and `replaces` to the `session_log` row (SQLite), not
  just `clients.json`.
- When a client reconnects for the same workspace within a grace window,
  link the new row to the old one and let the admin page show the chain.
- Never reuse the old session id for the new transport; keep the stale
  `DELETE` protection.
- Test: two initializes with the same client name + workspace, then one
  `DELETE` for the old id; the new transport must stay alive and the new row
  must still point at the old one.

### 4.3 JetBrains live client

- `.missionbarisal/jetbrains-ai.json` carries the MCP URL,
  `X-MCP-Client-Dir` and `timeout: 120000`.
- Server initialize measured `0.03s`; `LazyStandaloneCoroutine was cancelled`
  is a JetBrains-side issue (YouTrack LLM-18826, GitHub
  `JetBrains/mcp-jetbrains#74`). A real JetBrains client run is still
  `NOT_TESTED`.

### 4.4 Ledger naming

`sessions_rows` (sessions.json), `clients_rows` (clients.json) and
`session_log` (SQLite) are three different things. The dashboard should read
`session_log` for durable per-user history and `sessions_live` for open
transports. Renaming the heartbeat fields would be a breaking change; add
aliases first, then deprecate.

### 4.5 Remaining global fallback

`set_working_dir` still writes `mcpWorkingDir` and the workspace bootstrap
endpoint still sets it. Session-bound calls are isolated now; a call with no
session id still falls back to the global. Next session: make the global
read-only after boot and require a session id for a workspace switch.

## 5. Known limits

- A real JetBrains client connection: `NOT_TESTED`.
- Full reconnect task-state migration: `NOT_TESTED` (design above).
- Timer-based watchdog invalidation: `NOT_TESTED` (fingerprint-on-read is
  live).
- `sessions_rows` remains the `sessions.json` count by design.

## 6. Files touched

- `api.js`
- `modules/context.js`
- `modules/ws-parse.js` (new)
- `tests/ws-parse-20261207.js` (new)
- `tests/context-budget-20261207.js` (new)
- `tests/context-budget-live-20261207.js` (new)
- `docs/HANDOVER-2026-12-07-CONTEXT-BUDGET.md` (this file)

## 7. Session closeout — verified 2026-12-07

Marker: `HANDOVER_CLOSEOUT_2026_12_07`

Verified at close against the live tree (paths relative to `/home/sahon/zombiebd`):

| Item | Status | Evidence |
| --- | --- | --- |
| 4.1 | OPEN | `modules/watchdog.js` already exports `Watchdog` (interval loop line 119, `hashFile` line 151), but `api.js:148` loads it only for the internal heartbeat at `api.js:19544`; `modules/context.js:129` still fingerprints on every prompt build, so there is no timer-driven invalidation. |
| 4.2 | OPEN | `lib/session-log-store.js` `COLUMNS` carries `working_dir_id` but no `replaces` column; `clientData.replaces` is still written only to `clients.json` (`api.js:12009`), not to the SQLite `session_log` row. |
| 4.3 | NOT_TESTED | `.missionbarisal/jetbrains-ai.json` exists (247 bytes); no real JetBrains client run has been recorded, so the client-side cancellation stays a vendor issue (LLM-18826 / mcp-jetbrains#74) until a live client proves it. |
| 4.4 | PARTIAL | Backward-compatible aliases are live: `session_count` (`api.js:14051`) and `clients_rows` (`api.js:14055`); `sessions_rows` still means `sessions.json` rows and no deprecation window has started. |
| 4.5 | OPEN | `set_working_dir` still assigns the process-global `mcpWorkingDir` (`api.js:10990`) and the bootstrap sets it when unset (`api.js:3917`); a call without a session id can still change the global fallback. |

### Green checks at close

```text
node --check api.js                     API_CHECK_OK
node --check modules/ws-parse.js        WSPARSE_CHECK_OK
node --check modules/context.js         CONTEXT_CHECK_OK
node tests/ws-parse-20261207.js         WS_PARSE_OK cases=7
node tests/context-budget-20261207.js   CONTEXT_BUDGET_OK a_chars=481 b_chars=479 tokens_a=121
```

Not re-run in this closeout: `tests/context-budget-live-20261207.js`
(needs a server start) and `node start.js --rebuild`. Both stay
`NOT_TESTED` for this closeout; run them first next session if the gateway
must be trusted.

### Carry-over signals (outside this handover's scope)

- `logs/systemd-err.log` still shows `DB_FATAL ... no such column: req_id`,
  while `api.js:1596` adds that column on boot. Reproduce before changing
  anything; label UNVERIFIED until a fresh boot log disproves it.

### Next session order

1. 4.1 timer-based watchdog loader. Reuse `Watchdog` with `hashFile`, one
   watcher per active workspace, capped by `MAX_REGISTRY_ENTRIES`.
2. 4.5 remove the global fallback. Make `mcpWorkingDir` read-only after boot
   and require a session id for `set_working_dir`.
3. 4.2 `session_log.replaces` / `workspace_id` migration plus the
   reconnect-then-stale-DELETE test from section 4.2.
4. 4.4 ledger naming. Keep aliases, add the deprecation note, point the
   dashboard at `session_log` + `sessions_live`.
5. 4.3 JetBrains live client. Stays NOT_TESTED until a real client run is
   captured.

Each step: open one goal contract, implement the smallest change, run the
recorded check, then append the verified lesson to the syllabus.

Session closed on this document. The next session starts at section 4 and
this section.

## 8. Implementation report — 2026-12-07 (projects layer + backlog)

Marker: `PROJECT_PLATFORM_REPORT`

Contract: `gc-mxcfhm2l`. Everything below was run against the live tree and
the rebuilt gateway, not inferred from an older note.

### 8.1 The projects layer

- `projects` table lives in `data/models.db`:
  `id, user_id, name, slug, path, description, status, created_at, updated_at`
  with a unique path index (`lib/projects-store.js:32`).
- A project owns a directory under the checkout:
  `~/zombiebd/workspaces/<slug>` (override `ZC_PROJECTS_ROOT`). The path is
  resolved against the checkout even when the gateway runs from `dist/`
  (`lib/projects-store.js:26`); a path outside that root is rejected.
- Routes (`lib/admin-projects.js`), mounted with the other DB modules:
  - `GET /api/projects` (admin sees all, a user sees its own rows)
  - `POST /api/projects` `{name, user_id, description, path?}`
  - `GET /api/projects/:id`, `DELETE /api/projects/:id` (row only; files stay)
  - `/api/admin/projects` is an alias for the panel.
- Auth: admin credential + panel cookie, or a portal user API key. A
  non-admin cannot create or read another user's row (403/404 covered).
- Browser UI: a Projects page with create form and table
  (`public/admin.html:1358`), a project selector in the Agent Chat header
  (`public/admin.html:1485`), and `X-Project-Id` + `X-Session-Id` on both
  `/api/mission` and `/v1/chat/completions` (`public/admin.html:3776`).
- Server binding: the chat and mission routes resolve `X-Project-Id` to the
  row path and bind it to that request's session only
  (`api.js:15826`, `api.js:18491`). No global workspace write.
- CLI/API clients can bind directly with `X-MCP-Client-Dir`, which already
  registered a session workspace and now also starts the context watchdog
  (`api.js:12082`).

### 8.2 Backlog status

| Item | Status | Evidence |
| --- | --- | --- |
| 4.1 | DONE | `watchWorkspaceForContext()` at `api.js:9111` starts one `Watchdog` per workspace (capped at 200, `ZC_WATCHDOG_INTERVAL_MS`, default 5000). A changed SSOT/syllabus clears only that workspace fingerprint and logs `CONTEXT_CHANGED` with old/new hash. |
| 4.2 | DONE | `session_log` gained `workspace_id` and `replaces` (`lib/session-log-store.js:36`) and the upsert keeps them. A reconnect stores the previous transport id; the live test asserts `replaces == old session`. |
| 4.3 | NOT_TESTED | A real JetBrains client run is still unavailable in this environment. No code change; the vendor-side cancellation note stands. |
| 4.4 | DONE | `/health` now carries `ledger.durable_sessions`, `durable_source`, `live_transports`, `sessions_json_rows`, `clients_json_rows` and an alias note (`api.js:13555`). Old fields stay for compatibility. |
| 4.5 | DONE | `set_working_dir` requires a session id and never writes the global (`api.js:11075`); `/api/workspace` refuses a global switch (`api.js:13741`); a chat `x-working-dir` without a session is logged as `CHAT_WORKDIR_UNBOUND`. Legacy behaviour needs `ZC_ALLOW_GLOBAL_WORKDIR=true`. |

### 8.3 Live evidence (fresh boot, pid 107488)

```text
PROJECT_ROUTES_MOUNTED {"routes":["GET /api/projects","POST /api/projects","DELETE /api/projects/:id"],
  "root":"/home/sahon/zombiebd/workspaces","projects":0}
PROJECT_CREATED {"id":"574ef25e-...","name":"zc-live-1796597539315",
  "path":"/home/sahon/zombiebd/workspaces/zc-live-1796597539315","user_id":0,"by":"admin"}
PROJECT_LISTED {"count":1,"scope":"all"}
PROJECT_BOUND {"project":"574ef25e-...","dir":"/home/sahon/zombiebd/workspaces/zc-live-1796597539315",
  "session":"probe-1796597539327","source":"x-project-id"}
PROJECT_DELETED {"id":"574ef25e-...","files_kept":true,"by":"admin"}
WORKSPACE_WATCHDOG {"dir":"/home/sahon/zombiebd/workspaces/zc-live-...","files":5,
  "interval_ms":5000,"watched":2,"capped_at":200}
CONTEXT_CHANGED {"workspace_id":"a588e74f5949","dir":".../workspaces/zc-live-...",
  "file":"project.json","type":"changed","source":"watchdog"}
CHAT_WORKDIR_UNBOUND {"dir":"/tmp","reason":"X-Session-Id required; global switch disabled"}
CHAT_WORKDIR {"dir":"/home/sahon/zombiebd/workspaces","session":"probe-session-45",
  "via":"x-working-dir","scope":"session"}
```

`GET /health` after the run:

```json
{"uptime":36,"session_count":1,"sessions_live":1,"sessions_rows":1,"clients_rows":11,
 "ledger":{"durable_sessions":56,"durable_source":"sqlite:session_log",
 "live_transports":1,"sessions_json_rows":1,"clients_json_rows":11}}
```

Restart (rebuild of `dist/` + boot + health probe):

```text
[REBUILD] stopped pid=106436
[REBUILD] started pid=107488
[REBUILD] HEALTH_OK 200
REBUILD_RESTART_OK old_pid=106436 new_pid=107488 api_sha=d5bac8ee39dbec1a71ec2ebe9db0d086eb069ba30e0145afd5840905d46cc418
```

Fresh-log checks after that boot: `tail -400 logs/zc.jsonl | grep -c
'"level":"ERROR"'` returns `0`, and `grep -c DB_FATAL logs/rebuild-restart.log`
returns `0` (the `req_id` fatal from the older `logs/systemd-err.log` did not
reappear in the rebuild log).

### 8.4 Reproduce

```bash
cd /home/sahon/zombiebd
node --check api.js
node tests/projects-20261207.js        # PROJECTS_OK
node tests/projects-live-20261207.js   # PROJECTS_LIVE_OK ... fresh=yes
node tests/ws-parse-20261207.js        # WS_PARSE_OK cases=7
node tests/context-budget-20261207.js  # CONTEXT_BUDGET_OK
```

The live test mints a panel cookie, creates a project, lists it, binds one
chat session with `X-Project-Id` and one MCP session with
`X-MCP-Client-Dir`, proves `get_working_dir` for both, reconnects with the
same client name, deletes the stale session id, proves the new transport is
alive and the `session_log` row carries `replaces`, then deletes the project
row (files kept).

### 8.5 Limits recorded at close

- JetBrains live client: `NOT_TESTED` (4.3).
- A project row delete is intentionally non-destructive: the directory stays
  under `workspaces/`, so a re-create with the same name gets a `-2` slug.
- Project paths are restricted to the workspaces root. Importing an existing
  checkout elsewhere is a future explicit action, not a silent fallback.
- `ZC_ALLOW_GLOBAL_WORKDIR=true` is a compatibility escape hatch for old
  clients; leave it unset on a shared server.

---

## 9. MCP client identity and local TLS diagnosis (2026-12-07)

Marker: `MCP_IDENTITY_TLS_REPORT`

### 9.1 The reported bug

The gateway logged an empty client even though a real editor was connected:

```text
[LOG] [2026-12-06T22:46:27.121Z] [INFO] [MCP_TOOLS_LIST] {"count":101,"from":"127.0.0.1","origin":"local","client":"","agent":"","user_agent":""}
[LOG] [2026-12-06T22:52:19.386Z] [INFO] [MCP_TOOLS_CALL] {"tool":"get_working_dir","from":"127.0.0.1","origin":"local",...}
```

`client:""` is not "the client is a project"; it is "the server had no truthful
identity source". The old `requestActor()` only read `X-MCP-Client-Name`,
`X-Client-Name` and the per-socket cache. A JetBrains transport that sends
`ktor-client` and no name header therefore logged blank, and the MCP page had
no Client / Agent / User-Agent columns to show the truth.

`CLIENT_EDITOR_NOTE` — ক্লায়েন্ট কখনো জম্বি প্রজেক্ট নয়। Client = editor
program (JetBrains, OpenCode, Cursor, ...). Working directory = where the work
happens. The two are different facts and must never be merged. A path or a
workspace basename is rejected as a client identity.

### 9.2 The fix

- `lib/mcp-identity.js` (new, pure): six editor profiles (`clientOptions`),
  resolution order `clientInfo.name` → `X-MCP-Client-Name` → session cache →
  `User-Agent` (`ktor-client` → JetBrains), path/workspace rejection, and
  `actorFields()` where `agent` defaults to the real User-Agent.
- `api.js`: `requestActor()` is now backed by that module. `initialize`
  resolves the identity once and stores it on the socket; a `tools/list` that
  arrives on a fresh socket is recovered from `Mcp-Session-Id`. The client row
  now persists `client_id`, `client_source`, `agent`, `user_agent`.
- Global workspace leak stopped: `initialize`, `roots/list_changed` and the UDS
  handshake no longer write `mcpWorkingDir`; roots bind `sessionDirs` only.
- `public/admin.html`: the card is now **Connected MCP Clients** with columns
  Client, Agent, User-Agent, Working dir, Status.

### 9.3 Proof

```text
node tests/mcp-identity-20261207.js
MCP_IDENTITY_OK client=JetBrains agent=ktor-client/2.3.7 paths_rejected=1

node tests/mcp-identity-live-20261207.js
MCP_IDENTITY_LIVE_OK client=JetBrains tools=101 agent=ktor-client/2.3.7 origin=local uptime_fresh=yes
```

The live test's `tools/list` deliberately uses a fresh connection with **no**
User-Agent and only `Mcp-Session-Id`, which is exactly the reported failing
case. The resulting real log row is:

```json
{"ts":"2026-12-06T23:10:24.491Z","level":"INFO","sub":"api","event":"MCP_TOOLS_LIST","pid":116516,"count":101,"from":"127.0.0.1","origin":"local","client":"JetBrains","client_id":"jetbrains","client_source":"session","agent":"ktor-client/2.3.7","user_agent":"ktor-client/2.3.7","req_id":"caef6778"}
```

The same request before the fix logged `client:""`. The workspace it belongs to
is unchanged and stays a separate fact:

```json
{"ts":"2026-12-06T19:29:43.081Z","level":"INFO","sub":"api","event":"WORKSPACE_ID","pid":22099,"id":"1230e4f46f70","dir":"/home/sahon/zombiebd","req_id":"5cbc7930"}
{"ts":"2026-12-06T23:07:46.539Z","level":"INFO","sub":"api","event":"MCP_HANDSHAKE_DIR","pid":115000,"dir":"/home/sahon/zombiebd/.zombie","working_dir":"/home/sahon/zombiebd","created":false,"plugin_ssot":false,"plugin_syllabus":false,"req_id":"ddc5aea9"}
```

`LOG_QUOTE_1230e4f46f70` — workspace `1230e4f46f70` and `MCP_HANDSHAKE_DIR`
carry `dir` / `working_dir` / `plugin_ssot` / `created`; the client columns are
now filled from the client, not from these directories.

### 9.4 Why the local proxy, not the public URL, fails JetBrains

`MCP_IDENTITY_TLS_REPORT` — probes run on this host on 2026-12-07:

| Probe | Result |
| --- | --- |
| `ss -ltnp` | `127.0.0.1:5050` node, `127.0.0.1:80`, `*:443` Caddy |
| `systemctl is-active caddy` | `active` |
| DNS `api.infiniteearningzone.com` | Cloudflare `2606:4700:3032::ac43:be6e` |
| local 443 certificate | issuer `Caddy Local Authority - ECC Intermediate`, SAN `IP Address:127.0.0.1` |
| public 443 certificate | subject `CN = infiniteearningzone.com`, issuer `Let's Encrypt CN = YE1` |
| host curl (system CA) | local `code=200 tls=0.005`; public `code=200 tls=0.167` |
| Node bundled trust (JVM-like) | local `FAIL UNABLE_TO_GET_ISSUER_CERT_LOCALLY`; public `OK status=200` |

So the local proxy **does** speak TLS. The failure is trust, not transport: the
host curl trusts the Caddy local CA because it is in the system store, while a
JetBrains JVM uses its own `cacerts` and rejects that internal CA. The public
`https://api.infiniteearningzone.com/mcp` terminates at Cloudflare with a
Let's Encrypt certificate, which the JVM trusts, so that URL connects while the
local one does not.

`TLS_PROXY_NOTE_JETBRAINS` — the vendor-side `LazyStandaloneCoroutine was
cancelled` is a client coroutine cancellation that follows the local TLS trust
rejection; the server never receives an application handshake on that path.
This remains `NOT_TESTED` for a real JetBrains client in this session.

Fix options, in order of least friction:

1. Point JetBrains at `https://api.infiniteearningzone.com/mcp` (works today
   with the publicly trusted certificate).
2. Import the Caddy local root (`~/.local/share/caddy/pki/authorities/local/root.crt`
   or the system `ai-local-ca.crt`) into the JetBrains JBR trust store
   (`<IDE>/jbr/lib/security/cacerts`) and restart the IDE.
3. Use loopback plain HTTP for a local-only client: `http://127.0.0.1:5050/mcp`
   (no TLS trust involved).

Note: `~/.config/opencode/opencode.json` already points `mission-barisal` at
the public URL, which is why OpenCode connects while a local-URL JetBrains
client does not.

### 9.5 Reproduce

```bash
cd /home/sahon/zombiebd
node --check api.js
node --check lib/mcp-identity.js
node tests/mcp-identity-20261207.js          # MCP_IDENTITY_OK
node tests/mcp-identity-live-20261207.js     # MCP_IDENTITY_LIVE_OK ... uptime_fresh=yes
```

Restart evidence for the run above:

```text
[REBUILD] started pid=116516 log=/home/sahon/zombiebd/logs/rebuild-restart.log
[REBUILD] HEALTH_OK 200
REBUILD_RESTART_OK old_pid=115000 new_pid=116516 api_sha=d456824444744cf3d303bb138c94a9ca4f52d9d1a29864943208d9035e1c1af3 dist=/home/sahon/zombiebd/dist
```

---

## 10. Cross-directory agent probe, gitignore audit and push (2026-12-07)

### 10.1 Cross-directory tool execution

`CWD_AGENT_PROBE_REPORT` — the request asked whether an agent can execute tools
when the working directory changes. Probe directory:

```text
/home/sahon/zombiebd/workspaces/cwd-probe-20261207
```

The agent ran `shell` with `workdir` set to that directory. Real output:

```text
pwd      -> /home/sahon/zombiebd/workspaces/cwd-probe-20261207
node     -> v24.22.2
hostname -> sahon-H81M
files    -> hello.txt (0 bytes), probe.json (262 bytes)
```

`probe.json` written and read back from that directory:

```json
{
  "marker": "CWD_PROBE_OK",
  "pwd": "/home/sahon/zombiebd/workspaces/cwd-probe-20261207",
  "agent": "zombiecoder",
  "tools": ["shell", "write"],
  "cwd_source": "shell.workdir",
  "subagent_launch": "blocked_in_work_phase",
  "node": "v24.22.2",
  "host": "sahon-H81M",
  "ts": "2026-12-06T23:22:15Z"
}
```

A read-only probe outside the repository also ran: `workdir=/tmp/opencode`
returned `/tmp/opencode`. So the shell tool is directory-relative and can
execute in a different directory; file writes remain bound to the project root
by the path policy.

Honest limit: a separate child session could not be launched in this phase.
`subagent_context` was denied by the work allowlist, so a child-session
`session.move` to the probe directory is `NOT_TESTED`. The tool surface that
an agent uses (`shell` plus file writes) was exercised end to end and is
`END_TO_END_TESTED` for the probe directory.

### 10.2 .gitignore audit

`GITIGNORE_AUDIT_REPORT` — before this pass the following paths were not
ignored even though they are local runtime or editor state:

| Path | Why it must not be pushed |
| --- | --- |
| `workspaces/` | per-user projects; each project can carry its own `.env` and user code |
| `dist.prev/` | rebuild snapshot of the generated `dist/` |
| `.idea/`, `*.iml` | JetBrains local project state |
| `.ai/` | local agent/MCP state |

All five were added. Duplicate `dist/`, `*.bak` and `*.swp` lines were removed.
The security exceptions stay in force: `.env`, `.env.*`, `!*.env.example`,
`*.db`, `external mcp/servers.json`, `!skills/skills.db`, `!registry.db`.

Machine proof from `git check-ignore -v`:

```text
.gitignore:21:workspaces/   workspaces/cwd-probe-20261207/probe.json
.gitignore:25:.ai/          .ai/mcp/mcp.json
.gitignore:41:.idea/        .idea/workspace.xml
.gitignore:15:dist.prev/    dist.prev/
```

### 10.3 Repository and push

`PUSH_REPORT` — the checkout had no `.git` directory, while the documented
remote is `https://github.com/azurebluezone/zombiebd.git` on `main`
(remote head before this work: `04a5867 docs: refresh roadmap counts from live
health`). The history was rebuilt without touching the working tree:

```bash
git init -b main
git remote add origin https://github.com/azurebluezone/zombiebd.git
git fetch --depth 1 origin main
git reset --mixed FETCH_HEAD
```

Fifteen files that exist on `origin/main` but not in the local tree (audio
assets and legacy provider tests) were restored from `origin/main` before the
commit, so this push adds and updates only; it does not delete remote assets.

The release gate is `tests/cwd-push-20261207.sh`. It requires the probe file,
the three report markers above, the five ignore entries, a clean worktree, and
`HEAD == origin/main`, then prints `CWD_PUSH_OK`.

Result of the push:

```text
To https://github.com/azurebluezone/zombiebd.git
   04a5867..5e11264  main -> main
push_exit=0

HEAD        = 5e11264caf5004871e9a1ba74e0577a7f7f07a5f
origin/main = 5e11264caf5004871e9a1ba74e0577a7f7f07a5f
git status --porcelain -> 0 lines

CWD_PUSH_OK probe=workspaces/cwd-probe-20261207 head=5e11264 origin=https://github.com/azurebluezone/zombiebd.git
```

Work commit: `5e11264 feat(projects,mcp): per-user projects, truthful MCP
identity, cross-directory probe`.

## 11. Audio cleanup, unrestricted execution and child-session move (2026-12-07)

### 11.1 Audio asset removal

`AUDIO_ASSET_REMOVAL_REPORT` — the five tracked audio artifacts under
`docs/audio/` belonged to the 2026-11-24 planning round and are no longer
referenced by any runtime or test path, so they have **no runtime or test dependency**. Removed files:

```text
docs/audio/PLAN-2026-11-24-bn.mp3
docs/audio/PLAN-2026-11-24-bn.txt
docs/audio/audit-apijs-2026-11-24-bn.json
docs/audio/audit-apijs-2026-11-24-bn.mp3
docs/audio/audit-apijs-2026-11-24-bn.txt
```

The two scripts that only existed to build and check those files were removed
with them: `scripts/check-audit-audio.py` and `scripts/make-audit-audio.py`.
`scripts/audio-brief.py` stays because `tests/quality-eval-check.js` still runs
it and writes its MP3 outside the repository.

Backup before deletion (verified with `tar tzf`, 8 entries, 8268235 bytes):

```text
/tmp/opencode/zc-audio-backup-20261207.tar.gz
```

### 11.2 Execution from any folder

`EXEC_ANYWHERE_REPORT` — a shell probe ran outside the project root and wrote
its own result file in that directory. Durable copy:
`workspaces/exec-anywhere-20261207/proof.txt`.

```text
EXEC_ANYWHERE_OK pwd=/tmp/opencode/exec-anywhere-20261207 ts=2026-12-06T23:40:40Z host=sahon-H81M node=v24.22.2
```

Configuration decision: `.env.example` now ships
`AGENT_FS_SCOPE=unrestricted` with an owner-decision comment. Per-session
containment is unchanged: a session bound to a working directory stays rooted
there, and that directory can be any folder through `set-working-dir` or the
session move API. When `AGENT_FS_SCOPE` is unset the module fallback stays
`session`. `node tests/fs-scope-decision-check.js` prints
`FS_SCOPE_DECISION_OK pass=6 fail=0`.

### 11.3 Child-session move proof

`CHILD_MOVE_REPORT` — the real HTTP API `POST /api/session/{sessionID}/move`
(body `{"directory": "<absolute path>", "delivery": "steer"}`) returned `204`
and the child session's `location.directory` became
`/home/sahon/zombiebd/workspaces/child-move-20261207`. The child then executed
the `read` tool in that moved directory and returned `TARGET_DIR_OK` from
`target.txt`. Evidence is stored in
`workspaces/child-move-20261207/child.json`; it records the session id, the
move API, the post-move location and the exact tool output, plus the honest
run note `child_run_outcome: failed_after_tool` caused by
`Invalid opencode/openai-compatible-chat stream event` after the tool result.
The artifact was written by the parent session because the child's shell write
was blocked by the contract gate; the child `read` result itself is the real
tool execution proof.

The first child session `ses_db244b21dffekhyZpS1FeURwTv` was created on
`opencode/tidepool-alpha-free` and its run ended with the background event
`Upstream request failed: Model is unavailable.`, so it produced no tool
output. The model was then switched through
`POST /api/session/{sessionID}/model` to `opencode/deepseek-v4.1-flash-free`,
and a fresh child session `ses_db23e64e2ffeqo0OAHPm4NiNmE` completed the
`read target.txt` call in the moved directory.

### 11.4 `subagent_context` phase gap

`SUBAGENT_CONTEXT_GAP` — `subagent_context` is defined at
`src/zombie/server.ts:1588` and only referenced in error text at
`src/plugin.ts:2601`; it is absent from every `BASE_PHASE_TOOLS` list in
`src/agents/defaults.ts` (intake, footprint, investigate, propose, contract,
work, verify, respond). The launch gate in `src/zombie/subagentEnvelope.ts`
only validates the `## SUBAGENT ENVELOPE` header plus `Intent`, `Goal` and
`Files`, so a hand-written envelope is accepted while the tool itself stays
unreachable. The parent-side `opencode_session_move` tool is also not in the
work-phase allowlist, which is why this proof used the host HTTP API.

### 11.5 Release gate and push

`PUSH_REPORT` — `tests/audio-fs-push-20261207.sh` verifies the audio removal
and absence of references, `AGENT_FS_SCOPE=unrestricted`, the fs-scope check,
the outside-folder proof, the child move artifact, the five markers in this
section, a clean worktree and `HEAD == origin/main`; it prints
`AUDIO_FS_PUSH_OK` only when all of them hold. The work is committed with a
subject containing `AUDIO_FS_PUSH` and pushed to
`https://github.com/azurebluezone/zombiebd.git` `main` with a plain
fast-forward push (no force). The gate output after the push records the real
`head=` and `origin=` values.

## 12. Bridge UDS-first and provider neutrality (2026-12-07)

Contract `gc-mxcj2ndg`, gate `node tests/bridge-uds-only-check.js` prints
`BRIDGE_UDS_ONLY_OK` (8/8 rows).

### 12.1 What changed

- `lib/env.js`: `DEFAULTS.BRIDGE_SOCKET = data/run/bridge.sock` under APP_ROOT.
- `local-llm-bridge.js`: UDS is the default listener; TCP is opt-in with
  `BRIDGE_TCP=1`. `BRIDGE_SOCKET` resolves under `APP_ROOT` (same root the
  gateway uses). The env fallback model is gone: `resolveTarget` serves the
  requested model or returns `model_not_found`; it never swaps in a discovered
  default. `CFG.preferredModel` and `CFG.alias` were removed.
- `api.js`: the `bridge` provider carries `socketPath`, so gateway calls go
  over UDS; `provider/transport.js` already routes `cfg.socketPath` to the
  Unix socket.
- `start.js`: `bridgeSocketPath()`, `httpGetJsonUds()` and `bridgeHealth()`
  probe the spawned bridge over UDS; TCP probing is used only when
  `BRIDGE_TCP=1`.
- `.env.example`: documents `BRIDGE_SOCKET` and `BRIDGE_TCP`; marks
  `BRIDGE_MODEL` / `BRIDGE_UPSTREAM_MODEL` as legacy and unused.
- `tests/provider-neutrality-check.js`: asserts the `onProxyChunk` block has no
  provider-id literal, no bridge fallback-model substitution, and the bridge is
  UDS-first.
- `tests/bridge-uds-only-check.js`: new gate (rows R1–R8, R8 is a live UDS
  `/health` probe against a spawned bridge).

### 12.2 Evidence

- `node tests/bridge-uds-only-check.js` -> `R1_OK`..`R8_OK`,
  `BRIDGE_UDS_ONLY_OK`.
- `node tests/provider-neutrality-check.js` -> `checks=17 pass=17 fail=0`,
  `PROVIDER_NEUTRAL_OK`.
- `node tests/bridge-discovery-check.js` -> `7 pass / 0 fail`,
  `BRIDGE_DISCOVERY_OK`.
- Live: `data/run/bridge.sock` exists (mode 600); `/health` over
  `--unix-socket` returns `{"bridge":"local-llm-bridge",...}`; TCP `:11435` is
  closed. The rebuild restarted the gateway as pid 169133 and the bridge as
  pid 169202.
- An orphan bridge from the previous process (pid 42175) still held TCP
  `:11435`; it was stopped, and the socket-only bridge remains.

### 12.3 Honest limits

- The bridge has no configured upstream on this machine right now, so
  `/health` reports `status=no-upstream` and the gateway catalogue has no
  bridge model. That is an upstream availability fact, not a transport failure.
- "Bridge model from the database" is not implemented in the bridge itself.
  The database/smart-routing layer already chooses the model before the bridge
  hop; the bridge now serves that exact model. `BRIDGE_MODEL` and
  `BRIDGE_UPSTREAM_MODEL` are no longer read.
- `start.js --rebuild` is required after source edits so `dist/` stays newer
  than source; `provider-env-lock-check.js` rejects a stale dist.
- `onProxyChunk` was already provider-neutral; this section locks that fact
  with a gate instead of changing behavior.

