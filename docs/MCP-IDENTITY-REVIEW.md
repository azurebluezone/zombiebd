# MCP identity field review — `requestActor()` and `actorFields()`

Date: 2026-12-10
Reviewed files: `api.js` (lines 4351-4458), `lib/mcp-identity.js` (whole file)
Labels: `SOURCE_VERIFIED`, `NOT_TESTED`, `UNVERIFIED`

IDENTITY_FIELDS_REVIEWED

## 1. Field map as the code actually is

`api.js:4426-4458` builds the actor object:

| Field | Source | Evidence |
| --- | --- | --- |
| `from` | `socketAddress(req) \|\| "unknown"` | `api.js:4447`; `socketAddress` also honours `x-forwarded-for` (`api.js:4351-4365`) |
| `origin` | `requestOrigin(req)` | `api.js:4448`; loopback becomes `"local"`, unix socket stays `"unix"` (`api.js:4386-4389`) |
| `client`, `client_id`, `client_source`, `agent`, `user_agent` | `mcpIdentity.actorFields(req, {cached, workspaces})` | `api.js:4442-4445` |
| `proxy` | `mcpIdentity.headerValue(req.headers, "x-mcp-proxy")` | `api.js:4456` |

`actorFields` returns `client`, `client_id`, `client_source`, `agent`,
`user_agent` (`lib/mcp-identity.js:212-218`). `agent` prefers `x-agent-id`,
then `x-mcp-agent`, then the cached agent, then the real User-Agent
(`lib/mcp-identity.js:207-216`) — the review's statement that the real
User-Agent is reported as the agent holds only when no explicit agent header is
present.

## 2. The flagged `socketIdentity` subtlety — checked, claim is a misread

Review claim: "`mcpSessionIdentity(req)` is called only when
`socketIdentity.client` is not truthy; but a `socketIdentity` object may carry
`agent` or `user_agent` without `client`, in which case `sessionClient` is
skipped."

Actual code, `api.js:4430`:

```js
const sessionClient = socketIdentity.client ? null : mcpSessionIdentity(req);
```

The condition is the opposite of the claim's conclusion: when
`socketIdentity.client` is **falsy** (including the case where only `agent` or
`user_agent` is cached), `mcpSessionIdentity(req)` **is** called. The session
lookup is skipped only when a socket client is already known, which is the
intended behaviour.

The real, smaller effect is precedence, not a skip: `api.js:4431-4441` seeds
`cached` from the session row first and then overlays `socketIdentity`, so a
socket-cached `agent`/`user_agent` wins over the session row. That is a
deliberate override by the field that was observed on this exact socket.

Status of the claim: `SOURCE_VERIFIED` as a misread of `api.js:4430`. No code
change was made, because changing it would duplicate a lookup that already
happens.

## 3. `workspaces: [CHECKOUT_ROOT, mcpWorkingDir]` — confirmed

`api.js:4444` (and `api.js:4466`, `api.js:4476`) pass both roots into
`actorFields`. `looksLikeProject()` rejects any candidate that is a path or the
basename of a known workspace (`lib/mcp-identity.js:102-107`), so a project
folder can never become `client`. Confirmed by
`tests/mcp-identity-20261207.js` cases 2-4.

## 4. `proxy` stays empty unless the client sends it

`api.js:4456` reads only the header. The live log shows
`"proxy":""` on both `MCP_INIT` and `MCP_TOOLS_LIST`, which is consistent: no
editor config sent `x-mcp-proxy`. `client.js` now solves this at the source by
writing the header into every adapter.

## 5. What is still unproven

- `NOT_TESTED`: a live editor round-trip after adding `x-mcp-proxy`; the
  gateway has not yet logged a non-empty `proxy` value from a real client.
- `UNVERIFIED`: whether JetBrains AI Assistant forwards custom `headers` at
  all; its official page documents `url` only, so the review does not claim it.
- `UNVERIFIED`: `from` for a proxied request that keeps the socket alive —
  `socketAddress` prefers `remoteAddress` and only uses `x-forwarded-for` after
  the socket is gone.
