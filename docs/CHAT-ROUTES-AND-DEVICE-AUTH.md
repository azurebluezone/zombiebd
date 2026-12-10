# Chat routes, session capture and device authorization

Status: phase 1 is implemented in this tree. Phase 2 (the `/chat` routes, the
admin popup handshake and MCP device authorization) is specified here first so
the next change has a fixed contract.

## 1. What phase 1 changed

| Area | Change | File |
| --- | --- | --- |
| Backups grid | DataTables is destroyed before the body is rewritten, and the empty state is never initialised as a DataTable. The warning `Requested unknown parameter '1' for row 0, column 1` came from a one-cell `colspan=4` loading row being read against a four-column header. | `public/admin.html` |
| Conversation turns | New `session_messages` table stores each user prompt and assistant answer. | `lib/session-message-store.js` |
| Admin chat view | Clicking a session lists its conversations; clicking a conversation renders chat bubbles, user on the right and agent on the left, ten turns per page with Load earlier. | `public/admin.html` |
| Attribution | Each conversation row carries user, working directory and transport; the session detail joins the owner name and email. | `lib/session-conversation-store.js`, `api.js` |
| User data | `last_ip`, `device_info` and `last_seen` are written on session issue and on every API-key request; the admin user view shows browser sessions plus MCP session counts and an encrypted-key indicator. | `api.js`, `lib/session-conversation-store.js` |
| Boot | `scripts/bootstrap-db.js` creates `session_log`, `session_conversations` and `session_messages`; only missing columns are added. | `scripts/bootstrap-db.js` |

## 2. Data model

```
sessions (browser login sessions, token hash only)
  |
  +-- session_log (one row per client session, transport = http | mcp)
        |
        +-- session_conversations  PK (session_id, conversation_id)
              |   user_id, editor, client_id, agent, agent_id, model, provider,
              |   transport, project_dir, message_count, request_count,
              |   prompt_tokens, completion_tokens, created_at, last_active
              |
              +-- session_messages  (role = user | assistant)
                    content, content_chars, agent, model, provider, tokens,
                    req_id, metadata, created_at
```

Rules:

- One session can contain many conversations; one conversation belongs to one
  session. The pair is the primary key.
- Bodies live only in `session_messages`, capped at 200000 characters, and are
  HTML-escaped at render time. Logs keep ids, counts and timing, never content.
- Deleting a conversation removes its messages. Deleting a session removes its
  conversations, messages, `session_log` row and `request_log` rows.
- Migration is additive: `CREATE TABLE IF NOT EXISTS` plus `ALTER TABLE ... ADD
  COLUMN` for a missing column. No row is replaced or dropped.

## 3. What a client sends

Request headers used by the chat and MCP paths:

| Header | Purpose |
| --- | --- |
| `Authorization: Bearer <key>` | API key or session token |
| `x-session-id` | Stable client session id |
| `x-conversation-id` | Thread id inside that session |
| `x-client-id` | Editor or client name (VS Code, OpenCode, Kilo Code, web) |
| `x-working-dir` | Local folder where the client is running |
| `x-project-id` | Project workspace id, project routes only |

Resolution order for the conversation id: `x-conversation-id`, then body
`conversation_id` / `conversationId`, then the session's own `conversation_id`,
then the session id. The value is trimmed and capped at 200 characters.

## 4. Phase 2 — `/chat` and `/chat/project/:id`

Status: implemented in `lib/chat-session-routes.js`, mounted before the static
file serve in `api.js`.

`GET /chat` serves the gate page. `GET /chat/project/:projectId` requires a
signed-in user, resolves the project row, and serves the same page only when
`project.user_id` equals the session user. A signed-out visitor is redirected to
`/login?next=...`; another user's project id returns 404, not 403.

The completion endpoint must not be reachable from plain `/chat`.

| Route | UI | Completion | MCP tools | Directory |
| --- | --- | --- | --- | --- |
| `/chat` | chat view | no | no | the user's working directory |
| `/chat/project/:projectId` | project chat view | yes, `/v1/chat/completions` | yes | the managed project directory |

Project directory and working directory are different things:

- Project directory is created and managed from the web under the per-user
  workspace (`workspace/<projectId>`), owns its SSOT and belongs to a user id.
- Working directory is whatever local folder the client opened. It is recorded
  as attribution (`x-working-dir`, `working_dir`), never used as the project
  root, and never trusted as a filesystem path from the browser.

Guard rules for `/chat/project/:id`:

1. Resolve the project by id and confirm `project.user_id` equals the session
   user; otherwise 404, not 403, so ids are not probeable.
2. Reject any id containing `/`, `\` or `..`; compare the resolved real path
   against the workspace root with `path.relative`.
3. Only this route may request completion and MCP tools; `/chat` returns 405 on
   completion paths.
4. Pass `project_id` and `working_dir` separately into the ledger.

### 4.1 User-scoped chat data

The browser chat uses these endpoints with the session cookie
(`credentials: 'include'`):

| Route | Returns |
| --- | --- |
| `GET /api/chat/bootstrap[?project_id=]` | signed-in user, owned projects, the bound project |
| `GET /api/chat/conversations[?project_id=&limit=]` | only conversations whose `user_id` is the caller |
| `GET /api/chat/conversations/:conversationId?session_id=` | one conversation plus stored turns; 404 for a foreign id |
| `POST /api/chat/projects` | create a project for the caller; no name defaults to the user's name, and the store generates the id |

Every completion that carries a browser `Origin`/`Sec-Fetch-Site` header needs
a valid session (cookie, Bearer session token or user API key); otherwise the
gateway answers 401 `BROWSER_CHAT_AUTH_REQUIRED`. The same rule applies to
`POST /api/chat/upload`. Native clients keep their explicit API-key contract.

The chat page sends `x-session-id`, `x-conversation-id`, `x-client-id: web`
and, on a project route, `x-project-id`. The gateway records
`session_conversations.user_id` and `project_id`, so the same thread can be
restored later by its owner and filtered by project. BYOK remains: when the
user configures a custom `baseUrl`, the model call goes to that provider with
the user's own key; the gateway session only gates the built-in web chat.

## 5. Phase 2 — admin token verify handshake

When an admin pastes `ADMIN_TOKEN` and clicks Verify:

1. `POST /api/admin/verify` (or the existing `/api/admin/agents` probe) checks
   the token server-side. The token is compared, never echoed back.
2. The panel opens the admin window with `window.open('/admin/zombie', '_blank',
   'noopener,noreferrer')`.
3. The opener shows a toast notification ("Admin verified — panel opened") and
   registers a one-time `message` listener.
4. The new window posts `{type: 'zc-admin-ready'}` back to the opener; the
   opener replies with `{type: 'zc-admin-callback', ok: true}` and removes the
   listener. `event.origin` and `event.source` are checked on both sides.
5. The token is kept in `sessionStorage` for the tab, not in a URL and not in
   the opener's `localStorage`. Browser-side data the panel needs (last page,
   filters, selected table) goes to `localStorage` under a namespaced key.

## 6. Phase 2 — MCP device authorization

Modelled on the OAuth 2.0 Device Authorization Grant used by GitHub CLI:

1. The MCP URL is added to an editor. The editor calls
   `POST /api/auth/device/code` with its client name and version.
2. The server returns `device_code`, `user_code`, `verification_uri`,
   `expires_in` (900 seconds) and `interval` (5 seconds). The device code stays
   server-side; only the short user code is shown.
3. The user opens `https://api.infiniteearningzone.com/device`, signs in, enters
   the user code, and approves the device. Name, platform, browser user agent,
   IP and requested scopes are stored on the device row.
4. The editor polls `POST /api/auth/device/token` every `interval` seconds with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code`. Responses are
   `authorization_pending`, `slow_down`, `expired_token`, `access_denied`, or an
   access token.
5. The token is stored hashed, bound to the user and device, and can be revoked
   from the admin user view. A `WWW-Authenticate: Bearer` 401 tells the client
   to restart the flow.

## 7. Industry research: source, observation, application

| Source | What the page says | What we apply |
| --- | --- | --- |
| [VS Code MCP servers](https://code.visualstudio.com/docs/agent-customization/mcp-servers) | Remote servers use HTTP endpoints; review publisher, endpoint and requested access; do not paste credentials into chat or shared configuration. | Device approval UI and per-user tokens; no shared secret in `.vscode/mcp.json`; trust prompt before tools run. |
| [OpenCode server API](https://opencode.ai/docs/build/api) | Session is first class: list, create, get, update, delete, messages, agent/model switch, MCP connect/disconnect, project routes. | `session_conversations` + `session_messages` mirror list/get/messages/delete; project routes stay separate from chat routes. |
| [Kilo Code sessions](https://kilocode.ai/docs/advanced-usage/sessions) | Session history is persisted locally with metadata and can be reopened. | Durable SQLite ledger keyed by session and conversation, with agent/model/provider metadata. |
| [MCP authorization spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization) | OAuth 2.1; `Authorization: Bearer` on every request; 401 plus `WWW-Authenticate`; PKCE; `resource` parameter binds the token to the server; tokens must be audience-validated. | Device flow issues audience-bound tokens for the MCP endpoint; every request carries Bearer; 401 drives re-auth; PKCE for the browser leg. |
| [GitHub device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow) | `device_code`, `user_code`, `verification_uri`, `expires_in`, `interval`; poll until `authorization_pending` clears; `slow_down`, `expired_token`, `access_denied`. | Same fields, polling interval and error codes in section 6. |

## 8. Verification

```bash
node scripts/bootstrap-db.js
node tests/chat-user-project-scope-check.js
node tests/session-messages-admin-check.js
node --check api.js
```

`tests/chat-user-project-scope-check.js` prints
`CHAT_USER_PROJECT_SCOPE_OK` only when project auto-creation, user-scoped
restore, the project filter, the foreign-id 404 and the page routes all pass
against a real SQLite file.
