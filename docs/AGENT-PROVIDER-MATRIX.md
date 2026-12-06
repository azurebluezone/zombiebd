# Agent routing matrix

Agents are configuration data: a persona, a role, and a model id. They are
not provider-specific code paths. The same agent can point at a concrete
catalog model or at a Smart Route group such as `auto:2`; changing that
mapping must not require a source edit or a restart-only special case.

## Sources of truth

| Layer | File / store | Rule |
|---|---|---|
| Seed default | `agent/<id>.js` | Used for a new database and for missing rows. Must name a model that exists in the live catalogue, or a real Smart Route group (`auto` / `auto:<n>`). |
| Runtime value | SQLite `agents.model` | The admin-selected value. It is not overwritten by the seed once non-empty. |
| In-memory | `AGENTS` | Reloaded after `POST /api/admin/agents`; direct DB edits require a restart. |
| Route groups | `model_groups` | The group id (`auto:<n>`) is a real model id and can be mapped like any other model. |

A model name is not a provider identity. Several providers can advertise the
same name; the gateway resolves the configured provider list and walks it in
priority order with fallback. When a name is ambiguous and only one provider
is healthy, prefer the unambiguous model id in the agent row instead of
relying on provider ordering.

## Current mappings

These are the seeded defaults in this tree. The live DB may differ because an
operator changed a row through the panel; the routing check validates the DB,
not this table.

| Agent | Role | Model |
|---|---|---|
| `bug-hunter` | debugging | `auto` |
| `code-guru` | architecture | `auto` |
| `customer-experience-specialist` | customer experience | `auto` |
| `doc-king` | documentation | `auto` |
| `ecommerce-operations-analyst` | ecommerce operations | `auto` |
| `perf-wizard` | performance | `auto` |
| `qa-tyrant` | quality | `auto` |
| `security-hero` | security | `auto` |
| `team-heart` | general | `auto` |

`auto` resolves the current default Smart Route group, so the same seed works
after a group is renamed or replaced. `auto:<n>` pins one exact group id; use
it only when that pin is intentional. Both are real model ids in
`/api/v1/models?include=virtual`.

The table is intentionally not a provider-diversity plan. An agent maps to
the model that is suitable and available; forcing one agent per provider
turns a quota or an offline server into a product failure.

## Changing a mapping

Use the admin route so the in-memory registry refreshes immediately:

```bash
curl -s -X POST http://127.0.0.1:5050/api/admin/agents \
  -H "X-Admin-Token: $ADMIN_TOKEN" \
  -H "Cookie: $ZC_PANEL_COOKIE" \
  -H "Content-Type: application/json" \
  -d '{"id":"code-guru","model":"auto:2"}'
```

`$ZC_PANEL_COOKIE` is the live HttpOnly cookie minted by
`GET /admin/zombie`; a bare token is rejected by `/api/admin/*`. The route
preserves every omitted field, so only `id` and the field being changed are
required for an update.

## Verification

```bash
node tests/agent-provider-matrix-check.js
node tests/live-integration-check.js
```

The first check reads the live `agents` table, requires each enabled row to
name a model present in `/api/v1/models` or a real Smart Route group, then
runs one real streaming tool call through `code-guru`; either the client or
the gateway may execute the call, and the answer must contain a nonce that
only the tool result can reveal. The second check proves the full request/response and agent
paths, including mapping an agent to `auto:2` and restoring the row.

## Tool replay

Gemini 3.x attaches an opaque `thoughtSignature` to a model function call.
OpenAI clients do not have a field for it, so `provider/gemini.js` remembers
the signature by tool-call id for the next turn. The cache is bounded and
expires after ten minutes; it is routing state, not a credential. If the
signature is missing the upstream rejects the follow-up with HTTP 400, which
is a real adapter failure, not a reason to special-case an agent.

## What not to do

- Do not branch on an agent id in routing code. Agent ids are data.
- Do not branch on a provider name to grant privileges, quotas or a fake identity.
- Do not hardcode a model in a test as the expected provider; validate the
  model id, the live catalogue, and the actual response instead.
- Do not add a fallback that reports success for a model that never answered.
- Do not put a hidden or zero-width marker in source, tests, or `.env`;
  `node tests/encoding-sanity-check.js` rejects those codepoints.