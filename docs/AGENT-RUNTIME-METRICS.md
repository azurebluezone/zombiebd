# Agent runtime: context budget, metrics, any-path execution, local TLS

Contract: `gc-mxcpl6jm`
Gate: `node tests/agent-runtime-tls-metrics-check.js`
Marker: `AGENT_RUNTIME_TLS_METRICS_OK`
Stream/routing gate: `node tests/stream-terminal-frame-check.js` -> `TEXT_INTEGRITY_STRICT_OK` (contract `gc-mxcsndcw`)

## 1. Why a provider failure stops execution, and what the marker is for

An LLM call decides which tool to run. If every provider that serves the model
fails, no decision exists, so the agent loop cannot choose a tool. That is not a
marker bug: it is the model layer.

The marker path (`[[TOOL:exec]]...[[/TOOL]]`, `executeR2tRequest`,
`basicR2tExecutor` in `api.js`) is the **provider-free executor**: it parses an
explicit tool block from the request and runs it without any provider. It is
opt-in (`R2T_ENABLED=false`) because it executes OS commands taken from request
text. So the marker is the fallback for "no provider", not a replacement for
one. Removing markers would remove the only provider-free execution path.

Provider failure is explicit, never a silent success:

- unknown model -> HTTP 400 `model_not_found` (`api.js` proxy model guard)
- every provider exhausted -> HTTP 502 with the last provider failure message
  (`api.js` "No provider that serves this model succeeded"); the error carries
  no per-provider attempt list

A local model runtime would let the LLM itself keep working with no remote
provider. On this host no `ollama`, `llama-server` or `llama-cli` binary is
installed, so that path is `NOT_TESTED` (R7), not claimed.

## 2. Session-layer context budget (one ceiling for every model)

The boundary lives in this gateway, not in a provider tier. `promptBudgetFor(model)`
(`api.js`) computes one ceiling:

- provider window known: `max(512, contextWindow - maxTokens reserve)`
- provider window unknown: the session ceiling
- effective: `min(provider budget, ceiling)`; `PROMPT_MAX_TOKENS` overrides the
  ceiling, otherwise `SESSION_PROMPT_CEILING = 7168`

A model with no declared window, including the sandbase `:free` model, gets
7,168 instead of "unlimited". Routing never reads the `free` catalog label, so
there is no free tier and no separate provider. The provider window can only
tighten the ceiling; it is never the place a request is blocked.

Live proof (`PROMPT_BUDGET` in `logs/YYYY-MM-DD.log`):

```
model=nvidia/nemotron-3.5-lightning-30b-a3b tokens=7079 budget=7168
model=deepseek/deepseek-v4.1-flash:free     tokens=7161 budget=7168
```

`--only=budget` reads the last budget row. `ZC_AGENT_ID=code-guru --only=agent`
runs the free model through the same agent path and tool loop.

### Every enabled model

`node tests/model-fleet-check.js` reads `data/models.db` and sends one tiny
tool-bearing chat turn per chat model. Current result: `PROBED=16`, 10 chat
models answered (9 returned a real tool call, 1 answered without one), 6
audio/guard models were reported `NON_CHAT` by capability, 0 rate-limited,
0 failures. `MODEL_FLEET_OK` prints only when every chat model answers.

## 3. End-to-end metrics (server log + tool execution)

| What | Where |
| --- | --- |
| per-call prompt tokens / budget / message count / tool count | `logs/YYYY-MM-DD.log` tag `PROMPT_BUDGET`, `PROMPT_TRIMMED` |
| agent start / completion + elapsed | tag `SINGLE_AGENT_START`, `SINGLE_AGENT_COMPLETE` (non-stream), `SINGLE_AGENT_STREAM_COMPLETE` |
| request usage (tokens/provider/model/elapsed) | `request_log` table, columns `prompt_tokens`, `completion_tokens`, `total_tokens`, `provider`, `model`, `elapsed_ms` |
| tool execution proof | the response `result.content[].text` plus the file on disk |

`--only=agent` runs a real `agent_single` in a fresh temp path and requires all
three of: the read secret echoed, `pwd` equal to that path, and
`agent-probe.txt` containing `agent-ok`. It then reads the completion row and
the budget row written during that run.

## 4. Execution from any OS path

`AGENT_FS_SCOPE` decides the policy (`lib/fs-scope.js`):

- `session` (default): session workspace + `ALLOWED_DIRS`
- `restricted`: session workspace + `ALLOWED_DIRS` + `$HOME`
- `unrestricted`: explicit operator opt-in, no boundary

A client that declares `roots` / `X-MCP-Client-Dir` is bound to that folder and
stays contained. A roots-less initialize declares no workspace, so it is not
bound to the checkout; with `AGENT_FS_SCOPE=unrestricted` such a call may run an
absolute `cwd` and absolute file paths anywhere the OS user can reach.

Live proof (`--only=path`): a bound session ran `pwd` in its own temp folder,
and an unbound call ran `pwd`, `write_file` and `read_file` in a second temp
folder outside the checkout.

## 5. Local TLS with Caddy

The edge is Caddy (`modules/edge-proxy.js`, `deploy/templates/Caddyfile.template`).
`tls internal` issues a certificate from Caddy's local CA, so loopback HTTPS
works offline. `--only=tls` starts Caddy on a free loopback port with:

```
https://127.0.0.1:<port> {
  tls internal
  reverse_proxy 127.0.0.1:5050
}
```

It then runs `openssl s_client -CAfile <caddy local root> -verify_return_error`
and requires `Verification: OK`, `Protocol version: TLSv1.3`, and HTTP 200 from
`/health` over HTTPS. Production apply stays opt-in (`EDGE_APPLY=0`); the gate
does not change the system trust store or bind port 443.

## 6. Commands

```bash
node tests/agent-runtime-tls-metrics-check.js
node tests/agent-runtime-tls-metrics-check.js --only=path
node tests/agent-runtime-tls-metrics-check.js --only=budget
node tests/agent-runtime-tls-metrics-check.js --only=agent
node tests/agent-runtime-tls-metrics-check.js --only=provider
node tests/agent-runtime-tls-metrics-check.js --only=tls
node tests/agent-runtime-tls-metrics-check.js --only=marker
node tests/agent-runtime-tls-metrics-check.js --only=limits
ZC_AGENT_ID=code-guru node tests/agent-runtime-tls-metrics-check.js --only=agent
node tests/model-fleet-check.js
node tests/text-integrity-check.js
node tests/stream-terminal-frame-check.js
```

## 7. Limits (honest)

- No local model runtime is installed (`ollama`/`llama-server`/`llama-cli` all
  absent), so provider-free LLM execution is `NOT_TESTED`.
- The live 502 exhausted-provider branch is source-verified; the live request in
  the gate uses an unknown model (400 `model_not_found`) because no configured
  provider is intentionally down.
- sandbase does not advertise a context window for `deepseek/deepseek-v4.1-flash:free`,
  so its provider-side window is `UNVERIFIED`; the session ceiling (7,168) still
  bounds every prompt we send to it.
- TLS is proven with a temporary Caddy instance on a loopback high port, not by
  applying the edge to port 443.

## 8. Stream integrity and route attribution

Contract `gc-mxcsndcw` (marker `TEXT_INTEGRITY_STRICT_OK`), commits `528bf59`
and `626fa44`, live `api_sha=edbdc8f6`.

### 8.1 Route label is never null

`PROXY_ROUTE` logged `smartRoute: null` for every direct model, because the
field was the Smart Route group id. It now logs `"direct"`:

```
04:48:33 PROXY_ROUTE {"model":"deepseek/deepseek-v4.1-flash:free",...,"smartRoute":"direct","stream":true}
04:49:14 PROXY_ROUTE {"model":"auto",...,"smartRoute":1,"stream":true}
```

### 8.2 Virtual ids never reach the provider catalog

`trackModelUsage` resolves a model for its usage row, and that lookup logged a
false `MODEL_NOT_FOUND {"model":"auto"}` before routing ran. Mission, agent ids,
Smart Route virtual ids (`auto`, `auto:<id>`) and the rebuild probe id `r2t` are
skipped by `shouldSkipModelUsage` in `lib/text-integrity.js`, called from
`trackModelUsage` in `api.js`. After the fix no `"model":"auto"` and no
`"model":"r2t"` warning appears.

### 8.3 Tool schemas always carry `parameters`

A client may send a function tool without `parameters` (a zero-argument tool).
sandbase rejected the whole body with
`tools[1].function: missing field parameters`; nvidia tolerated it, so the call
silently fell back. `normalizeTools` now fills
`{"type":"object","properties":{}}` before forwarding. Live proof: a streaming
call with a parameters-less tool returned 200 from `custom_2`.

### 8.4 Strict SSE terminal frame

When the upstream failed after the first byte, the gateway wrote a bare
`{error}` frame. Strict clients reject any non-`chat.completion.chunk` event
with `Invalid opencode/chat-completions stream event`. The terminal frame now
carries only spec fields and puts the message in `delta.content` (stream
failure branch in `api.js`).

### 8.5 Live UTF-8 proof

`STREAM_TEXT_INTACT` records the text the client receives:

```
04:48:37 STREAM_TEXT_INTACT {"model":"deepseek/deepseek-v4.1-flash:free","provider":"custom_2","assembled_chars":16,"assembled_bytes":44,"replacement_chars":0,"sha256":"4638caaa5d74b9a8"}
```

The request was `stream:true`; content was `স্ট্রিম ঠিক আছে।` with 25 frames,
0 bad JSON, `[DONE]` present, 44 bytes for 16 characters (Bengali is
multi-byte) and 0 U+FFFD. Transport decoding is stateful UTF-8
(`provider/transport.js`), so a character split across chunks cannot become
U+FFFD here.

### 8.6 Client and session provenance

| Question | Table or file |
| --- | --- |
| who called, from which workspace | `mcp_connections` (`lib/mcp-ledger.js`): client, client_id, client_source, protocol_version, handshake_status, session_id, workspace_dir, tools_list |
| which session, editor, directory | `session_log` (`lib/session-log-store.js`): editor, client_id, client_source, working_dir, working_dir_id, workspace_id, protocol fields |
| per-request attribution | `request_log` (`api.js`): req_id, session_id, editor, agent, model, provider, upstream_provider, tokens |
| OS, device, editor version | `sessions.json` `metadata` (`lib/session-registry.js`), filled only from `x-os-platform`, `x-editor-version`, `x-device-info` headers in `api.js`; never auto-detected |

Observed handshakes: `OpenCode 2.4.5` (protocol `2025-11-25`),
`vscode-agent-host/1.149.0` and `Mission Barisal Sync/1.0.0` (header identity),
all from `127.0.0.1`; workspace `1230e4f46f70` = `/home/sahon/zombiebd`.

### 8.7 Limits

- The foreign characters (`架构`, `estructure`) were already inside the stored
  incoming request text; where they entered is `UNVERIFIED`. From the gateway
  outward the path is proven clean by 8.5.
- `hardening-check` reports 25 pass and 4 fail, all four local-CA TLS
  (`unable to get local issuer certificate`). That is an environment trust
  problem, not a regression of this change.
