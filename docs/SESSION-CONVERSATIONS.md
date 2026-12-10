# Session → conversation ledger

## Why

A transport session is not a conversation. One client connection can carry many
threads, and each thread can be served by a different agent/model/provider.
`session_log` answers *which session connected*; this ledger answers *which
conversations that session produced, and what served each one*.

Industry reference (verified 2026-12-08):

- OpenCode keeps a session as a separate conversation with its own history,
  lists/removes sessions and remembers the directory and agent per session:
  https://opencode.ai/docs/cli/tui and https://opencode.ai/docs/build/api
- Kilo Code stores local session metadata and chat history in SQLite, keeps the
  repository, task metadata and conversation, and exposes session
  search/history: https://kilocode.ai/docs/advanced-usage/sessions and
  https://kilocode.ai/docs/code-with-ai/agents/session-history
- Vercel AI SDK persists messages per chat id instead of per process:
  https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence

The gateway follows the same shape: durable SQLite rows keyed by
`(session_id, conversation_id)`, no message bodies stored in the ledger.

## Table

`session_conversations` (SQLite, WAL):

| Column | Meaning |
| --- | --- |
| `session_id` | transport session (`session_log.id`) |
| `conversation_id` | thread id (`x-conversation-id` / body / session default) |
| `user_id`, `editor`, `client_id` | attribution |
| `agent_id`, `agent`, `model`, `provider` | who served the conversation |
| `transport`, `project_dir`, `title` | context |
| `message_count`, `request_count` | high-water messages, cumulative requests |
| `prompt_tokens`, `completion_tokens` | cumulative usage |
| `created_at`, `last_active` | epoch ms |
| `metadata` | JSON extension point |

Primary key: `(session_id, conversation_id)`. Indexes on `session_id`,
`conversation_id`, `last_active`.

## Migration rules

- `lib/session-conversation-store.js#ensureSchema` runs `CREATE TABLE IF NOT
  EXISTS` then one `ALTER TABLE ... ADD COLUMN` per missing column.
- It never drops, truncates or rewrites an existing row.
- `scripts/bootstrap-db.js` applies it before the gateway starts and is safe to
  run repeatedly; `scripts/boot-all.sh` calls it on every boot/reset.
- `node scripts/bootstrap-db.js --purge-conversations` is the only destructive
  switch, and it only clears this ledger.

## Admin API (panel session + `X-Admin-Token` required, POST only)

| URL | Body | Returns |
| --- | --- | --- |
| `POST /api/admin/sessions` | `{limit}` | sessions + `conversation_count`, agent/model/provider union |
| `POST /api/admin/sessions/list` | `{limit}` | alias of the above |
| `POST /api/admin/sessions/conversations` | `{session_id}` | session row + conversations with agent/model/provider, request/message/token counts |
| `POST /api/admin/sessions/delete` | `{session_id, confirm:true}` | deleted conversation/session/request counts |
| `POST /api/admin/conversations/delete` | `{session_id, conversation_id}` | rows removed |

The panel at `/admin/zombie` lists sessions from this API; clicking a row calls
the conversations endpoint and renders agent/model/provider details, with delete
buttons for one conversation or the whole session.

## Purge record

`data/session-purge.json` records the last destructive cleanup so the check can
prove that no conversation older than the purge timestamp survived.
