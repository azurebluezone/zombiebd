# MCP phase-allowlist block — root cause and resolution

Marker: `MCP_PHASE_ALLOWLIST_ROOT_CAUSE`
Date: 2026-12-10
Scope: agent runtime MCP gating versus project MCP transport

## Symptom

The attached `Plain Text.txt` transcript shows two remote MCP servers connected
with 101 tools each:

- `mission-barisal` — `https://api.infiniteearningzone.com/mcp`
- `blockedzombie-gateway` — `http://127.0.0.1:5050/mcp`

Tool calls made during the investigate phase were rejected by the runtime
allowlist. The transcript records the same phase block for both servers, and the
user reports that MCP tools cannot be called from another directory.

## Root cause

The rejection is the agent runtime's phase allowlist, not a project MCP parser
failure. A server can be connected (transport up, tools listed) while the
runtime still denies `tools/call` when the active phase's `mcpAllow` does not
include that namespace. The transcript states:

> investigate phase-এ টুল কল allowlist দ্বারা blocked

The project's own MCP transport is healthy. Both the stdio/admin architecture
check and the cross-directory end-to-end path pass against the live services
(see Evidence). No parser or cwd bug was reproduced.

The exact agent configuration entry that denied a specific namespace is not
visible from this project session: the plugin source/config lives outside the
project root and is read-only from here. That specific config line is
**UNVERIFIED**.

## Resolution

- Invoke remote MCP tools from a phase whose `mcpAllow` includes the namespace
  (work or verify), or add the namespace to the active phase allowlist in the
  agent configuration, then restart or reload the agent session.
- Do not patch `modules/mcp-protocol.js`, `mcp-client.js` or the universal
  adapter for this symptom; their live checks pass.
- Keep the project checks below in the release gate so a real transport
  regression fails loudly.

## Evidence

| Check | Command | Result |
| --- | --- | --- |
| MCP stdio/admin architecture | `node tests/mcp-architecture-check.js` | `checks=22 pass=22 fail=0`, `MCP_STDIO_ADMIN_OK` |
| Cross-directory MCP e2e | `node tests/mcp-e2e-any-dir-check.js --skip=push` | `R1=OK R2=OK R3=OK R4=OK`, `MCP_E2E_ANY_DIR_OK` |
| Live gateway MCP surface | `node tests/hardening-check.js` | `RESULT: HARDENING_OK pass=29 fail=0`; `/mcp tools/list` = 101 tools |
| SQLite usage bump | `api.js:16740`, `api.js:19178` | scalar `user.id` passed to `bumpUserUsage` |

The e2e run used the live adapter on `127.0.0.1:5400` and gateway on
`127.0.0.1:5050`; the `push` sub-check was skipped because the working tree
carries uncommitted changes unrelated to this finding.

## Regression commands

```bash
node tests/mcp-architecture-check.js
node tests/mcp-e2e-any-dir-check.js --skip=push
node tests/hardening-check.js
```

Expected markers: `MCP_STDIO_ADMIN_OK`, `MCP_E2E_ANY_DIR_OK`,
`RESULT: HARDENING_OK pass=29 fail=0`.
