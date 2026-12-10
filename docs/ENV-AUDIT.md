# Environment audit — `.env` and `.env.example`

Date: 2026-12-10
Project: `/home/sahon/zombiebd` (`zombiecoder` 3.2.1)
Backup before any edit: `.env.backup-20261210` (mode `600`, byte-identical to the old `.env`)

This file records what was removed, what was added, and what is still unproven.
Labels: `SOURCE_VERIFIED`, `CONFIG_VALIDATED`, `NOT_TESTED`, `UNVERIFIED`.

## 1. Why a stray key existed

The old `.env` line 190 held `proxy=https://127.0.0.1:8444`. It was not read by
any code path:

- a static scan found 258 distinct `process.env.X` reads plus 67 dynamic
  lookups; none of them read `process.env.proxy`;
- the gateway reads the relayed proxy value from the header, not from the
  environment: `api.js:4456` calls
  `mcpIdentity.headerValue(req.headers, "x-mcp-proxy")`.

The same mistake repeated twice more in the file: `working_dir` (line 36) and
`sessionVerifyUrl` (line 155), both lowercase camel/snake names that no module
reads. Long-standing shell convention is `UPPER_SNAKE`, and every real read in
this project follows it.

## 2. Removed keys

| Old line | Key | Reason |
| --- | --- | --- |
| 36 | `working_dir=/home/sahon` | not `UPPER_SNAKE`, zero static reads, shadowed by `APP_ROOT`/cwd logic |
| 155 | `sessionVerifyUrl=https://127.0.0.1/api/verify-session` | not `UPPER_SNAKE`, zero static reads, not referenced by any test |
| 190 | `proxy=https://127.0.0.1:8444` | not `UPPER_SNAKE`, zero static reads; replaced by `MCP_PROXY_URL` |

Result after the edit: `grep -cE '^(working_dir|sessionVerifyUrl|proxy)=' .env`
returns `0` (SOURCE_VERIFIED).

## 3. Added key and the URL decision

```
MCP_PROXY_URL=https://localhost:8444
```

Why this exact origin (`CONFIG_VALIDATED`):

- the local edge certificate `server.crt` carries `SAN: DNS:localhost` only,
  with no IP SAN, so `https://127.0.0.1:8444` would fail hostname verification;
- the listener is `127.0.0.1:8444`, reachable as `localhost`;
- `client.js` appends `/mcp`, giving `https://localhost:8444/mcp`, and sends it
  in the `x-mcp-proxy` header that `api.js:4456` reads.

The variable is documented in `.env.example` so the URL has one authority
instead of a lowercase orphan line.

## 4. What was deliberately not removed

A static scan reported 46 "unused" keys, but that number is not trustworthy:

- provider credentials are built dynamically, e.g. `CUSTOM_PROVIDER_${n}_KEY`,
  so `CUSTOM_PROVIDER_1_KEY`, `CUSTOM_PROVIDER_1_URL` and friends look unused
  to a literal `process.env.X` scan;
- 67 dynamic `process.env[...]` lookups cannot be resolved statically.

Deleting those would break live providers (`groq`, `custom_1`, `custom_2`,
`tokenrouter`, `ollama`, `coarena` are all active in the log below). Therefore
only the three provably unread, misnamed keys were deleted. Any other "unused"
key remains `UNVERIFIED`.

## 5. Gateway log evidence (2026-12-09T18:39)

Real log lines from this gateway, kept as evidence for the audit:

```
[LOG] [2026-12-09T18:39:07.632Z] [INFO] [SSE_CONNECTED] {"clientId":"mxgh2bg0-j5xk71","total":1}
[LOG] [2026-12-09T18:39:11.101Z] [INFO] [MODELS_DB_SYNCED] {"count":70,"providers":6,"path":"/home/sahon/zombiebd/data/models.db"}
[LOG] [2026-12-09T18:39:16.277Z] [INFO] [MCP_INIT] {"client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","version":"3.2.1","protocol":"2025-11-25","negotiated":"2025-11-25","fallback":false,"editor":"main-sync","id":"1","from":"127.0.0.1","origin":"local","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
[LOG] [2026-12-09T18:39:16.396Z] [INFO] [MCP_TOOLS_LIST] {"count":101,"from":"127.0.0.1","origin":"local","client":"Mission Barisal Sync","client_id":"main-sync","client_source":"header","agent":"client_id","user_agent":"Mission Barisal Sync/3.2.1 (main-sync)","proxy":""}
```

The logged field is `proxy:` with an empty value, and that is the audit's core
finding: no client sent `x-mcp-proxy`, so the proxy column stayed empty. `client.js` now sends that header from every editor
adapter, and the `MCP_PROXY_URL` variable is the single source of the value.

## 6. Remaining gaps

- `NOT_TESTED`: no real editor has connected yet with the new header, so the
  `proxy` column has not been seen filled by a live client.
- `UNVERIFIED`: JetBrains AI Assistant documents `url` for remote servers but
  does not document a `headers` field, so its proxy header may never arrive;
  identity still resolves from the Ktor User-Agent (`ktor-client`).
- `UNVERIFIED`: the 46-key "unused" list is a static-scan artifact; only the
  three removed keys are proven unused.

ENV_AUDIT_WRITTEN
