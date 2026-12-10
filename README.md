# ZombieCoder - Mission Barisal

A zero-dependency Node.js gateway for agents, MCP tools and OpenAI-compatible
clients. One process serves MCP over HTTP JSON-RPC, SSE, WebSocket and a Unix
socket, and serves the OpenAI chat API on `/v1`.

The project is named **Mission Barisal**. Every count and endpoint in this file
is either checked by a command in the repository or marked as unverified. The
live verifier is `bash scripts/install-verify.sh --quick`.

---

## Requirements

- **Node.js 24 or newer as its own runtime** - the installer places it at
  `~/.local/node-v24` after verifying the official SHA-256; the gateway never
  picks a `node` off `PATH`. `node:sqlite` is built in and there are no npm
  dependencies to install.
- Linux x86_64. The live evidence in this file was captured on Ubuntu 22.04.
- Optional: `llama.cpp` (`llama-server`) exposing an OpenAI-compatible
  `/v1` endpoint, or Ollama on `localhost:11434`.
- Caddy for the HTTPS edge. The installer sets up an internal CA for local TLS.

Windows: `scripts/install.ps1` exists but is **NOT_TESTED** on this Linux host.

---

## Fresh install: one line

```bash
curl -fsSL https://raw.githubusercontent.com/azurebluezone/zombiebd/main/install.sh \
  | bash -s -- "$HOME/zombiebd" --yes
```

The root `install.sh` is a bootstrap: it checks git/curl, clones the repo into
the target directory (default `$HOME/zombiebd`), then runs `scripts/install.sh`
inside the checkout. Pass `--check` to see the plan, `--clone-only` to stop
after the clone, or `--skip-kde` / `--skip-caddy` / `--no-start` through to the
installer. Re-running it pulls the checkout and is safe.

Manual path:

```bash
git clone https://github.com/azurebluezone/zombiebd.git
cd zombiebd
bash scripts/install.sh
```

`scripts/install.sh` performs these steps, in order, and can be re-run safely:

1. Installs Node.js 24+ as a separate runtime under `~/.local/node-v24`:
   downloads the official linux-x64/arm64 tarball and verifies its SHA-256.
   Nothing is installed into the system `node` path.
2. Installs minimal KDE Plasma (`plasma-desktop`, `kwin-x11`,
   `plasma-workspace`, `konsole`) when no Plasma session is present. It does
   not install or switch `sddm`.
3. Creates `.env` from `.env.example` when missing, keeps every existing value,
   fills missing keys, and generates admin tokens on first install. Secret
   values are never printed. It also creates
   `external mcp/servers.json` from `servers.example.json` when missing, so the
   same set of external MCP servers exists on a fresh clone; credentials stay
   in `.env`, never in that JSON.
4. Detects Ollama and records the `llama-local` alias.
5. Installs Caddy when missing, renders `/etc/caddy/Caddyfile` from the env
   contract, validates it, and reloads the service.
6. Trusts the Caddy local root CA when `TLS_MODE=internal`.
7. Starts the repo-root `start.js`, which rebuilds `dist/` from source on
   every run and then boots the gateway **from that `dist/`**, using
   `~/.local/node-v24/bin/node`. The build links `data/`, `logs/`, `cache/`,
   `.zombiecoder/`, `.missionbarisal/` and `.env` from the checkout into
   `dist/`, so a rebuild never erases runtime state. The gateway creates and
   seeds the SQLite database on first boot when `DB_BOOTSTRAP=1` is set. A
   missing DB without that flag stops with `DB_FATAL missing` (exit 78) instead
   of serving without proven capabilities.
8. Loads providers from `.env`; `lib/env.js` is the only place that knows
   hostnames, ports and provider URLs.
9. Runs the live verifier against `APP_URL` and prints the final sentinel.

Useful modes:

```bash
bash scripts/install.sh --check      # read-only preflight, writes nothing
bash scripts/install.sh --yes        # non-interactive
bash scripts/install.sh --skip-kde   # headless server
bash scripts/install.sh --skip-caddy # app only
bash scripts/install.sh --no-start   # configure and build, do not start
ZC_SUDO_PASSWORD_FILE=/secure/sudo.pw bash scripts/install.sh --yes  # non-interactive sudo
```

`ZC_SUDO_PASSWORD_FILE` is optional and read once to prime sudo; it is never
written into the repo, `.env`, or a process argument. Omit it for the normal
interactive prompt. Keep the file mode `0600`.

Manual path, if you already manage the services yourself:

```bash
cp .env.example .env                            # then edit the values you need
NODE="$HOME/.local/node-v24/bin/node"
"$NODE" start.js --build-only                   # build dist/ without booting
DB_BOOTSTRAP=1 "$NODE" start.js --start-all -s  # first boot: create the DB
"$NODE" start.js --start-all -s                 # later boots: DB must exist
systemctl --user restart zombiecoder-gateway.service   # same root launcher via systemd
bash scripts/install-verify.sh
```

The service unit runs the repo-root `start.js`, never the source tree and never
a copied `dist/start.js`. Every `--start-all` rebuilds `dist/` before booting,
so a restart cannot serve stale code. `dist/start.js` is not produced; a
leftover copy exits with code 78.

---

## Verified live state (2026-11-06)

| Item | Observed value | Command |
|------|----------------|---------|
| Gateway | `http://localhost:5050` | `curl -s localhost:5050/health` |
| gRPC | `localhost:5052` | `ss -ltnp` |
| Caddy | `:80` and `:443`, v2.11.7 | `caddy version` |
| TLS mode | `internal`, host `localhost` | `.env`, `openssl s_client` |
| Local HTTPS | HTTP 200, verify code 0 | `curl https://localhost/health` |
| Agents | 9 | `/health`, `/status` |
| MCP tools | 101 | `tools/list` over `/mcp` |
| Model rows | 111 | `/health` |
| Advertised catalogue | 121 entries | `/api/v0/models` |
| llama.cpp OpenAI | custom provider row, `http://localhost:9932/v1` | `/api/v0/models` |
| llama.cpp native | DB provider, type `llamacpp`, `http://localhost:9932` | `/api/v0/models` |
| llama.cpp model | `qwen3-1.7b-abliterated` | `/api/v0/models` |
| Ollama | `http://localhost:11434` | `/api/tags` |
| Local bridge | `localhost:11435`, backend `ollama`, model `qwen2:0.5b` | `/health` |
| MCP + OpenAI UDS | `UDS` first candidate `/tmp/zombiecoder/mcp.sock`; fallback `/var/tmp/zombiecoder/mcp.sock` | `ss -lxp`, `GET /api/transports` |
| Runtime Node | v24.22.2 | `/health` |
| Process manager | systemd user unit `zombiecoder-gateway.service` (`Restart=always`); a terminal run stops the unit and owns the port | `systemctl --user is-active` |

The two model numbers are different views: `/health` reports the SQLite row
count, while `/api/v0/models` reports the deduplicated catalogue the router can
actually address. Neither number is hardcoded in the docs test; the tool and
agent counts are.

### Local TLS trust

The Caddy root CA from `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`
is installed as `/usr/local/share/ca-certificates/caddy-local-root.crt` and
`update-ca-certificates` has been run. `curl` without `-k` therefore returns
`verify=0` for the local host.

### Edge is localhost

The Caddy edge serves `https://localhost` with its internal CA. `localhost`
resolves to `localhost`, so the verifier calls `https://localhost/health`
directly; no `--resolve`, no remote host and no Cloudflare tunnel is used.
The public `zombiecoder.my.id` hostname is an external deployment and is not
part of this verification.

---

## The Mission Barisal Agents (9)

Agent definitions live in `agent/*.js`; each file carries its persona inline.
The SQLite `agents` table is the runtime source of truth. The file `model`
default is used only when a DB row has no concrete model.

| ID | Role | Seed model |
|----|------|------------|
| `security-hero` | security | `auto` |
| `perf-wizard` | performance | `auto` |
| `doc-king` | documentation | `auto` |
| `qa-tyrant` | quality | `auto` |
| `team-heart` | general | `auto` |
| `customer-experience-specialist` | customer-experience | `auto` |
| `ecommerce-operations-analyst` | ecommerce-operations | `auto` |
| `bug-hunter` | debugging | `auto` |
| `code-guru` | architecture | `auto` |

A model name is a routing target, not a provider identity. The runtime binding,
the group-mapping rule and the tool-call acceptance test live in
[`docs/AGENT-PROVIDER-MATRIX.md`](docs/AGENT-PROVIDER-MATRIX.md). The runtime
source of truth stays the SQLite `agents` table:

```bash
node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync("data/models.db",{readOnly:true});console.log(db.prepare("SELECT id,model FROM agents").all())'
```

Calling an agent through the OpenAI API uses the agent id as the model name:

```bash
curl -s http://localhost:5050/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"team-heart","messages":[{"role":"user","content":"Reply with exactly: PONG"}],"max_tokens":200}'
```

`max_tokens` matters with the current reasoning model: 32 tokens can be spent
entirely on `reasoning_content` and return an empty `content`. A limit of 160
or more returned `PONG` in the verified run.

---

## MCP Tools (109)

The live registry is the only list that matters: 109 tools on 2026-12-10, all
carrying an `inputSchema`. Eight of them are aliases for the names editor
agents already use (`run_in_terminal`, `grep_search`, `memory`, ...); the
canonical tool is unchanged. `tests/docs-claims-check.js` audits this heading on
demand; documentation is advisory and never gates the runtime or the installer.

```bash
curl -s https://localhost/mcp \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://localhost' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Tool families in that registry: built-in workspace/shell/web/database tools,
plus external MCP servers for OCR, screen recording, TTS, Facebook Ads, public
APIs and the combined gateway. The exact installed set varies with the external
servers that are running; the verifier reads the live list instead of a fixture.

Tools are unauthenticated by design in this personal deployment (recorded
decision D6 in `docs/EDGE-RUNTIME-SPEC.md`). Origin checks still reject
cross-origin `tools/call` requests with HTTP 401.

One tool base, every surface: the gateway, `/api/connect`, the chat agent loop
and the universal adapter all dispatch through `executeMcpTool()`, and every
file tool resolves relative paths through `lib/tool-paths.js`. Connecting a
client, choosing a session directory and calling a tool from a directory other
than the server's cwd is documented in
[`docs/MCP-CONNECT-AND-PATHS.md`](docs/MCP-CONNECT-AND-PATHS.md); the contract
is tested by `node tests/tool-base-check.js`.

---

## Transports

| Transport | Endpoint | Wire format |
|-----------|----------|-------------|
| HTTP JSON-RPC 2.0 | `POST /mcp` | JSON-RPC request/response |
| SSE | `GET /mcp` | `text/event-stream` |
| WebSocket | HTTP upgrade | full-duplex JSON-RPC |
| Unix domain socket | `/tmp/zombiecoder/mcp.sock` | newline-delimited JSON-RPC |
| OpenAI HTTP | `POST /v1/chat/completions` | chat completions, optional SSE |
| gRPC | `localhost:5052` | h2c + protobuf |

The full live transport audit is:

```bash
node tests/all-transports-check.js
node tests/system-readiness-check.js
```

The install sentinel in this repository covers HTTP, HTTPS/TLS, origins, the
tool registry, the live working directory and one real agent request; it does not claim that
every transport in the table passed on the last run. Run the two commands
above for that evidence.

---

## Providers and routing

Providers come from two sources: the environment and SQLite (`providers`
table). Env seeds the first default and DB rows own the rest, so
`POST /api/admin/providers` persists a provider without touching `.env`. The
router resolves `model name -> provider -> adapter` and never writes a
provider choice into source code.

| Provider | Config | Notes |
|----------|--------|-------|
| `opencode` | `OPENCODE_*` | Free-tier models can return upstream 429; the router falls back, and there is no paid bypass. |
| `groq` | `GROQ_*` | Requires a valid key. |
| `gemini` | `GEMINI_*` | Requires a valid key; a free-tier daily quota is a provider result, not a gateway bug. |
| `ollama` | `OLLAMA_*` | Local endpoint, default `localhost:11434`. |
| `bridge` | `BRIDGE_*` | Local OpenAI-compatible bridge; same adapter contract. |
| `llamacpp` | `LLAMA_CPP_BASE` / `LLAMA_CPP_URL` | Native `llama.cpp` adapter; not a custom provider. |
| `custom_<N>` | `CUSTOM_PROVIDER_<N>_*` | Any positive integer, no cap. Always the OpenAI-compatible `/v1` adapter. |
| DB rows | admin panel or curl | Any id, type and endpoint; `custom_N` ids are restricted to `openai`. |

`custom_<N>` providers are OpenAI-compatible by contract: a native dialect is
rejected for a `custom_N` id. Native llama.cpp (`/completion`, no `/v1`) is a
DB row with type `llamacpp`, created in the admin panel — not a custom
provider. Endpoints come from the environment or the DB; the documented
`localhost` values are defaults, not provider privileges.

The URL pair `LLAMA_CPP_BASE` / `LLAMA_CPP_URL=${LLAMA_CPP_BASE}/v1` is an
optional anchor for your own custom-provider URL lines.

A CPU-served model gets its budgets from the same per-provider keys:

| Key pattern | Value | Why |
|-------------|-------|-----|
| `CUSTOM_PROVIDER_N_TIMEOUT_MS` | `300000` | a 5.7k-token prefill measured 132 s on this host; the 60 s default aborted real answers |
| `CUSTOM_PROVIDER_N_STREAM_TIMEOUT_MS` | `600000` | streaming has the same prefill plus generation |
| `CUSTOM_PROVIDER_N_MAX_PROMPT_CHARS` | `2500` | keeps persona and rules, drops SSOT/syllabus prose, session history and auto-injected tool schemas |

With the budget applied, one measured agent request returned
`CWD-OK` in 1.3 s with a warm prompt cache and 15.9 s cold; the same request
without it needed 132 s for prefill alone and then emitted a tool call instead
of text. Client-supplied tools still pass through; only the automatic
injection of all 101 schemas is skipped. Set the budget to `0` to disable it.

### Model choice is a preference, not a provider lock

Model names come from the live catalog, so removing a provider, letting a key
expire, or stopping a local server degrades service instead of breaking it:

| Caller | Resolution order |
|--------|------------------|
| agent chat | agent DB model → `AGENT_MODEL` → first usable live model |
| utility calls (intent, alignment, proof) | `UTILITY_MODEL` → first usable live model |
| streaming proxy | requested model, then the next provider that serves it |

`lib/model-choice.js` holds the shared rule (`chooseUsableModel`). The live
candidate list is ordered only by provider priority and health; no provider
category is privileged, so a stopped or rate-limited endpoint cannot shadow a
working one by virtue of being "local" or "cloud".

A 200 response whose body no normalizer dialect recognises is a provider
failure: it is marked, the next provider is tried, and when none is left the
caller gets the provider's own error text instead of an empty success.

```bash
node tests/provider-independence-check.js   # RESULT: PROVIDER INDEPENDENCE PASS
```

---

## Install verification

```bash
bash scripts/install-verify.sh
```

A deployment that uses remote providers only has no llama.cpp to probe. Run
the same gate with `--remote`; it reports the native adapter as `SKIP` instead
of inventing a result and keeps the rest of the checks live:

```bash
bash scripts/install-verify.sh --remote
```

Every field in the final line is a live check:

| Field | Meaning |
|-------|---------|
| `env=ok` | `scripts/check-env.js` resolved every service once |
| `installer=ok` | `scripts/install.sh --check` passed |
| `node=24` | running Node major is 24 or newer |
| `kde=present` | `startplasma-x11` or `plasmashell` exists |
| `tls=ok` | `https://localhost/health` returns 200 with verify code 0 |
| `origins=ok` | allowed origin 200, hostile origin 401 |
| `tools=101` | live `tools/list` count (default registry) |
| `providers=...` | at least one registered provider (Ollama, bridge, llama.cpp, cloud) owns a live model; no provider is a FAIL |
| `native=ok` | real llama.cpp `/completion` request through `provider/llamacpp.js`; `native=skipped` when llama.cpp is not configured and another provider is the local path |
| `db=seed` | 9 agent rows, no `MODELS_DB` sentinel |
| `build=ok` | `scripts/build.js` produced `dist/manifest.json` |
| `start=ok` | `/health` returns 200 with 9 agents |
| `agents=9` | `/status` agent count |
| `workdir=ok` | live `get_working_dir` is an existing path outside `/tmp`; `set_working_dir` is advertised |
| `reply=ok` | real agent completion requested from the project root |

A passing run ends with exactly:

```text
RESULT: MISSION BARISAL PASS env=ok installer=ok node=24 kde=present tls=ok origins=ok tools=101 providers=ok native=skipped db=seed build=ok start=ok agents=9 workdir=ok reply=ok
```

`native=ok` replaces `native=skipped` when llama.cpp is configured; the rest of
the line is unchanged.

Documentation is not part of this gate. `tests/docs-claims-check.js` can be run
separately when auditing the docs; a stale number there never fails an install
or changes runtime behaviour.

Logs and verification artifacts are written under `logs/verify/` in the
project, so they survive a reboot.

---

## Repository layout

| Path | Purpose |
|------|---------|
| `api.js` | HTTP/MCP/gRPC server, routing, provider registry, SQLite |
| `start.js` | boot, port cleanup, DB preflight, bridge spawn |
| `agent/` | agent definitions, personas and model resolution |
| `provider/` | OpenAI, Ollama, Gemini, Groq and OpenCode adapters |
| `normalizer/` | provider response normalization and streaming |
| `external mcp/` | local MCP servers (OCR, screen, TTS, ads, public API); `servers.example.json` ships, `servers.json` is local |
| `universal-adapter/` | adapter for external tool transports |
| `deploy/tools.json` | tool host manifest consumed by Caddy renderer |
| `scripts/install.sh` | fresh-clone installer |
| `scripts/install-verify.sh` | live verification sentinel |
| `provider/llamacpp.js` | llama.cpp native `/completion` adapter |
| `scripts/build.js` | self-contained `dist/` build |
| `scripts/env-ensure.js` | complete `.env` without overwriting values |
| `docs/EDGE-RUNTIME-SPEC.md` | edge/runtime contract and port map |
| `tests/` | live transport, readiness, docs and provider checks |

---

## Known limitations

- Public DNS for `api.zombiecoder.my.id` currently points at Cloudflare and
  returned HTTP 530 externally on 2026-11-06. Local HTTPS works.
- The `opencode` provider was rate-limited (`HTTP 429`) during the audit. A
  request that lands on it can fail even when the local stack is healthy.
- Groq's `qwen/qwen3.8-27b` has a 7000 input-tokens-per-minute limit on this
  account. A tool-loop second call can therefore return `HTTP 429` even after
  the first call succeeded, which is why no agent is bound to it.
- Gemini 3.x free tier allows 20 generate-content requests per day per model.
  Once that is spent the provider answers `HTTP 429` with a retry window of
  about 10 hours; the binding is still correct, the quota is not.
- llama.cpp spends completion tokens on `reasoning_content` before `content`;
  small `max_tokens` values return an empty answer with `finish_reason=length`.
- The gateway loads agent models into memory at boot. Editing the DB while it
  runs does not refresh routing until restart.
- KDE Plasma is installed on this host, but the active desktop session is
  still XFCE. The installer does not switch display managers.
- The Windows installer is present but unverified on this Linux host.
- Tool and model counts are point-in-time. External MCP servers and provider
  catalogues can change them; the docs test checks the two counts that are
  part of the install contract (agents and tools).

---

## Evidence discipline

Claims in this file follow one rule: a path, a command output or an HTTP
status, otherwise the claim is marked `UNVERIFIED`. The verification scripts
fail rather than print a green line they did not observe.

Project: Mission Barisal. Author: Sahon Srabon. Contact: infi@zombiecoder.my.id.
