# ZombieCoder server status - 2026-12-07

## Project identity
- project zombiecoder 3.2.1
- Evidence: `package.json:2` `"name": "zombiecoder"`, `:3` `"version": "3.2.1"`, `:5` `"description": "ZombieCoder / Mission Barisal gateway"`, `:8` Node >= 24.
- assistant ZombieCoder Chief Arbiter (AI agent, not human).
- workspace explored with tools: `package.json`, `logs/`, process list, `/health` probe and shell commands. No guess from the pasted SSOT.
- package.json and composer.json checked: `package.json` is present; `composer.json` is absent because this is a Node.js project.
- available commands explored: `ls`, `stat`, `pgrep`, `ps`, `grep`, `curl`.

## Pasted context
- pasted context acknowledged: the GitHub Copilot narration in the request is historical context from another workspace (`today`, Laravel); it is not a task in this session. The active task is the current ZombieCoder server log check. The requested `/home/sahon/Desktop/today/work` write is outside the working directory and is delivered there (see the delivery section below).

## Live health
- Probe: `curl -s -m 5 http://127.0.0.1:5050/health`
- Result: `"healthy":true`, `"version":"3.2.1"`, `"uptime":281`, `"agents":9`, `"models":17`, `"session_count":1`.
- health ok

## Current log
- File: `logs/2026-12-07.log` (mtime `2026-12-07 14:23 +0600`).
- Newest entries: `2026-12-07T08:23:41.070Z` status 200; `MCP_TOOLS_LIST count:101`.
- ERROR lines: 1 total, `2026-12-07T04:47:05.453Z [ERROR] [SERVER] {"error":"sanitizeForModel is not a function"}` - before the restart.
- Gateway process `81446` started `Mon Dec 7 14:18:59 2026` (+0600), i.e. `08:18:59Z`.
- errors after restart 0

## Tool budget live evidence
- File mtimes: `lib/tool-budget.js` 14:08:01, `api.js` 14:08:18, `.env` 14:08:29 (+0600), all before the 14:18:59 restart.
- 26 `TOOL_BUDGET` log lines contain the new `tokens_per_sec` field.
- Example: `sent:7`, `dropped:0`, `dropped_names:[]`, `tokens_per_sec:4000`, `bytes:20052`, `est_prefill_ms:1253`, `timeout_ms:300000`.
- tokens_per_sec 4000

## Out-of-root HTML delivery
- Path `/home/sahon/Desktop/today/work` is outside the working directory, and the page was created there with the `write` tool.
- Artifact: `server-status.html`, 5771 bytes, sha256 `beda38c062421539583ea987bd13788eaf96c8bcfc86548748bc74593ea70c61`.
- Verified by reading it back: doctype, title, table, closing tag, and the live markers `zombiecoder`, `3.2.1`, `healthy`, `81446`, `errors after restart`, `tokens_per_sec`, `uptime`.
- html delivered outside-root
- The earlier "policy-denied" label was wrong: reads outside the working directory are always allowed, and a write outside it is gated by the `external_directory` permission (default `ask`), not by a hard deny.
- Check: `node tests/external-path-check.js` -> `ZC_EXTERNAL_PATH_OK`; regression `node tests/server-status-check.js` -> `SERVER_STATUS_OK`.

## Labels
- Project identity, log lines, health, process start, file mtimes and TOOL_BUDGET lines: SOURCE_VERIFIED / LIVE_PROBE_PASSED.
- Out-of-root HTML: END_TO_END_TESTED (write tool, read-back and marker check), evidence `tests/external-path-check.js` -> `ZC_EXTERNAL_PATH_OK`.
