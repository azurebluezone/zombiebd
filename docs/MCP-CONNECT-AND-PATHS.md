# MCP connection and calling tools from any directory

One server, one tool base, any working directory. This document is the
operator's side of that contract: how a client connects, how the working
directory is chosen, and how an agent calls a tool when the file it wants is
not under the server's cwd.

Live state at the time of writing: **109 tools** (101 canonical + 8 aliases), `healthy=true`, version
3.2.1. The only authoritative list is the live one — never a snapshot in a
file.

---

## 1. One tool base

| Surface | Who serves it | Where the code lives |
|---|---|---|
| `POST /mcp` (HTTP), `GET /mcp` (SSE), WebSocket, UDS | the gateway | `api.js` `executeMcpTool()` |
| `/api/connect` (`read_file`, `write_file`, `list_directory`, `mission`, `agent`) | the gateway, delegating to `executeMcpTool()` | `api.js` |
| `/v1/chat/completions` agent loop | the gateway, same dispatcher | `api.js` |
| universal-adapter (stdio / HTTP / HTTPS) | the gateway's root tools (upstream-first) | `universal-adapter/registry.js` |

The adapter keeps its own sandboxed copies only as a **fallback** (and as the
surface for non-loopback network clients). A stdio client therefore gets the
same `read_file`, `grep`, `glob` and `list_directory` answers as a direct
`POST /mcp` call. Force one policy everywhere with:

```bash
ADAPTER_TOOL_SOURCE=upstream   # root tools for every transport
ADAPTER_TOOL_SOURCE=local      # adapter sandbox only (old behaviour)
```

---

### Does MCP need a token?

Short answer: **no for reading, yes for running.** The server itself starts and
serves `/mcp` with no credential at all — an MCP client connects, lists 109
tools and reads files/sessions/memory anonymously. What needs a token is the
subset that can change the machine.

| Without a token | With `Authorization: Bearer <ADMIN_API_KEY>` |
|---|---|
| connect, `tools/list`, `initialize` | same, plus: |
| `read_file`, `list_directory`, `glob`, `grep`, `read_ssot`, `read_syllabus` | `terminal` / `run_in_terminal`, `exec` |
| `web_search`, `calculate`, `get_time`, `memory_search`, agents, OCR/TTS | `write_file` / `create_file`, `delete_file`, `rename_file` |
| everything under `docs/`, `lib/`, `data/` | `db_query`, `db_list_tables`, `env_get`, `http_request` |
| | `set_working_dir`, `browse_cdp`, `open_browser` |

The privileged set is `PRIVILEGED_TOOLS` in `modules/surface-policy.js`. Two
rules the gate enforces, both regression-tested:

1. **Aliases inherit privilege.** `run_in_terminal` is `terminal`, so it needs
   the token too (`isPrivilegedMcpTool()` canonicalises the name *before*
   checking). Before this fix the alias ran `id -un` with no token at all.
2. **Prefixes do not launder privilege.** `public-api__terminal` is still
   `terminal`; `resolveToolAlias()` runs before the privilege check.

A third path exists for trusted local surfaces: `/api/mission` executes tools
in-process and only honours privilege when `MISSION_ALLOW_PRIVILEGED=true`.
When no token is configured at all the gate **fails closed** (deny) — it never
falls open. `ADMIN_TOKEN` / `ADMIN_API_KEY` / `MCP_ADMIN_TOKEN` are all
accepted as the Bearer value; the first non-empty one wins.

---

### Editor tool names (aliases)

An agent that grew up on VS Code/Copilot asks for `run_in_terminal`,
`grep_search` and `memory`. Those names are published as aliases of the real
tools, so the habitual call works instead of dying as `Tool not found`:

| Alias | Runs |
|---|---|
| `run_in_terminal`, `run_command` | `terminal` |
| `grep_search` | `grep` |
| `file_search`, `search_files` | `glob` |
| `list_dir` | `list_directory` |
| `create_file` | `write_file` |
| `memory` | `memory_search` |

Argument names are normalised too: `filePath`/`file_path`/`filename` → `path`,
`cmd`/`commandLine` → `command`, `file_text`/`text` → `content`, and
`query` → `pattern` where a glob is expected. `MCP_TOOL_ALIASES=0` removes the
aliases and leaves the catalogue strictly canonical.

---

## 2. Connect

| Transport | Endpoint | Notes |
|---|---|---|
| HTTP JSON-RPC | `POST http://127.0.0.1:5050/mcp` | simplest; `curl` works |
| SSE | `GET http://127.0.0.1:5050/mcp` | server push, same JSON-RPC |
| WebSocket | `ws://127.0.0.1:5050/mcp` | full duplex |
| Unix socket | `data/run/mcp.sock` | no port, local only |
| HTTPS edge | `https://localhost/mcp` | needs `Origin: https://localhost` |

Smoke test:

```bash
curl -s -X POST http://127.0.0.1:5050/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  | head -c 400
```

The response carries the catalogue in headers too:

```
X-MCP-Tools-Count: 109
X-MCP-Tools: read_file,write_file,list_directory,...
X-MCP-Tools-Truncated: 0
X-MCP-Tools-Ready: 1
```

`X-MCP-Tools-Ready: 0` means the external servers were still registering when
the call arrived; re-list once. `tools/list` itself waits for them (bounded by
`MCP_READY_TIMEOUT_MS`, default 30s), so this is rare.

### Client configuration

Generic `mcp.json` (VS Code, Cursor, Claude-style clients):

```json
{
  "mcpServers": {
    "mission-barisal": {
      "url": "http://127.0.0.1:5050/mcp",
      "headers": {
        "X-MCP-Client-Dir": "/home/xubuntu/zombiebd",
        "X-MCP-Client-Name": "vscode"
      },
      "timeout": 120000
    }
  }
}
```

JetBrains AI Assistant reads the same `mcpServers` block. Its coroutine
deadline is shorter than a long tool call, so keep `timeout` at 120000 or
above. `X-MCP-Client-Dir` **must** be a real path: an unexpanded
`${workspaceFolder}` is rejected and logged as `MCP_HEADER_UNEXPANDED`.

Stdio child (no port, dies with the editor):

```json
{
  "mcpServers": {
    "mission-barisal": {
      "command": "node",
      "args": ["/home/xubuntu/zombiebd/universal-adapter/index.js", "--stdio"],
      "env": { "AGENT_FS_SCOPE": "unrestricted" }
    }
  }
}
```

Use the absolute script path. A relative one is resolved against the client's
own cwd, which is how an adapter "not found" looks like a tool failure.

---

## 3. Which directory a call runs in

The directory is bound to the MCP **session**, decided at `initialize` in this
order:

1. `params.roots[].uri` (most clients send this),
2. `X-MCP-Client-Dir` header,
3. `X-ZC-Workspace-Id`,
4. the server's checkout root.

A session keeps its directory for its whole life. Changing it later needs an
explicit call (section 5). The list the server actually uses is published by
`system_info`:

```bash
curl -s -X POST http://127.0.0.1:5050/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"system_info","arguments":{}}}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(JSON.parse(s).result.content[0].text).paths))'
```

```json
{
  "cwd": "/home/xubuntu/zombiebd",
  "repo_root": "/home/xubuntu/zombiebd",
  "workspace_root": "/home/xubuntu/zombiebd",
  "scope": "unrestricted",
  "roots": [
    { "path": "/home/xubuntu/zombiebd", "exists": true, "directory": true },
    { "path": "/home/xubuntu", "exists": true, "directory": true }
  ]
}
```

### Relative paths

`lib/tool-paths.js` is the single resolver for `read_file`, `write_file`,
`delete_file`, `rename_file`, `list_directory`, `glob`, `grep` and `exec`:

1. the caller's working directory,
2. `WORKSPACE_ROOT` → `MISSION_WORKSPACE_ROOT` → `MCP_WORKING_DIR`,
3. the checkout root,
4. `ALLOWED_DIRS`, `EXTRA_ROOTS`,
5. `$HOME` — only when `AGENT_FS_SCOPE=unrestricted`.

The first path that exists wins; a miss reports every path it tried:

```
File not found: /home/xubuntu/zombiebd/Documents/700api.md
Searched: /home/xubuntu/zombiebd/Documents/700api.md, /home/xubuntu/Documents/700api.md
```

### Environment

| Variable | Meaning |
|---|---|
| `AGENT_FS_SCOPE` | `session` (default), `restricted`, `unrestricted` |
| `WORKSPACE_ROOT` | first root for relative paths |
| `MCP_WORKING_DIR` | fallback root when `WORKSPACE_ROOT` is empty |
| `ALLOWED_DIRS`, `EXTRA_ROOTS` | extra roots, comma separated |
| `ADAPTER_ROOTS` | override the adapter sandbox only (narrower box) |

With `AGENT_FS_SCOPE=session` (the safe default) only the session dir and
`ALLOWED_DIRS` are reachable. This deployment runs `unrestricted`, which is why
`/home/xubuntu` appears in the root list.

---

## 4. Call a tool from a different directory

Assuming the server's cwd is `/home/xubuntu/zombiebd` and the file is
`/home/xubuntu/Documents/700api.md`, all four forms work:

```bash
# a) absolute path — no directory context needed
curl -s -X POST http://127.0.0.1:5050/mcp -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{"path":"/home/xubuntu/Documents/700api.md"}}}'

# b) relative path — resolved through the shared roots above
curl -s -X POST http://127.0.0.1:5050/mcp -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{"path":"Documents/700api.md"}}}'

# c) search tools take an explicit base
curl -s -X POST http://127.0.0.1:5050/mcp -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"grep","arguments":{"pattern":"groq","path":"/home/xubuntu/Documents"}}}'
```

```bash
# d) bind the whole session to a directory at connect time
curl -s -X POST http://127.0.0.1:5050/mcp \
  -H 'Content-Type: application/json' \
  -H 'X-MCP-Client-Dir: /home/xubuntu/Desktop' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

Then every later call in that session resolves relative paths from
`/home/xubuntu/Desktop`.

### `grep` and `glob` accept both vocabularies

| Meaning | Accepted names |
|---|---|
| pattern | `query`, `pattern` |
| file filter | `include`, `glob` |
| result cap | `maxResults`, `maxMatches` |
| base directory | `path`, `dir` |

This is deliberate: the adapter and other MCP servers use `pattern`, the
gateway historically used `query`. Both now reach the same implementation.

---

## 5. Move an existing session

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call",
 "params":{"name":"set_working_dir","arguments":{"directory":"/home/xubuntu/Desktop","session_id":"<session>"}}}
```

`session_id` is required for a bound session; without it the call is refused
with `Working directory not changed: pass session_id ...`. The current value is
read with `get_working_dir`.

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Tool not found: x` | name not in the registry | `tools/list`; the gateway also resolves `server__tool`, unknown prefixes and bare names |
| `Tool not found: universal-adapter__list_directory` | adapter offline when the catalogue was built | restart the adapter; the gateway now falls back to the bare tool |
| `path outside allowed roots` | adapter sandbox narrower than the gateway | unset `ADAPTER_ROOTS`, or widen `AGENT_FS_SCOPE` |
| `File not found` with a long `Searched:` list | genuinely absent | pass an absolute path |
| `X-MCP-Tools-Count: 0` | startup still running | wait for `X-MCP-Tools-Ready: 1` |
| `Unauthorized: privileged tool` | `exec`, `db_*`, `write_file` need a token | send `Authorization: Bearer $MCP_ADMIN_TOKEN` |

---

## 7. Verify

```bash
node tests/tool-base-check.js      # one tool base, 26 checks, TOOL_BASE_OK
```

The live half of that test creates a file under `$HOME`, then reads it through
the gateway with a **relative** path while the server's cwd is the repo — the
exact case that used to fail.
