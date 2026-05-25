# SMS chat with Twilio + Blackbox text-chat

End-to-end sample for wiring a Twilio SMS number to a Blackbox agent via the
stateless [`POST /api/v1/text-chat/completion`](../../docs/agents/text-chat.md)
endpoint.

Channel: SMS. Transport from your service to Blackbox: HTTPS. Persistence: yours.

## Why this design

The Blackbox text-chat endpoint is **stateless**: the client owns the message
history and carries an opaque encrypted `state` blob between turns. That maps
cleanly onto SMS, where Twilio has no concept of a "conversation" — only
individual messages keyed by phone number.

Your service sits between Twilio and Blackbox and owns three things:

1. **Session lookup** — map an incoming `(From, To)` pair to an active chat row.
   The `To` matters because one tenant may run multiple Twilio numbers backed
   by different agents.
2. **Persistence** — store the transcript and the latest encrypted `state` so the
   next inbound SMS can resume mid-conversation.
3. **Delivery** — send the assistant reply back through Twilio (REST API, not TwiML)
   *from the same Twilio number that received the inbound message*.

## Message flow

```
┌──────────┐  SMS in   ┌──────────────────┐  POST /api/v1/text-chat/completion  ┌──────────┐
│ End user │──────────▶│  Your service    │────────────────────────────────────▶│ Blackbox │
│  phone   │           │ (this sample)    │◀────────────────────────────────────│          │
└──────────┘           │                  │  messages[], state, is_final        └──────────┘
     ▲                 │   sessions table │
     │   SMS out       │   messages table │
     │   (Twilio REST) │                  │
     └─────────────────└──────────────────┘
```

Per inbound SMS:

1. Twilio POSTs to `POST /sms/incoming` (`From`, `To`, `Body`, `MessageSid`).
   The webhook signature is verified before the body is processed.
2. Service finds an **active** session for the `(From, To)` pair, or creates
   one — calling `agentSelector.js` to decide which Blackbox agent should drive
   the new conversation. The chosen `agent_id` is then frozen on the session row.
3. Service appends the new `user` message to the history.
4. Service calls Blackbox `POST /api/v1/text-chat/completion` with:
   - `agent.id` — picked by the selector when the session was created.
   - `messages` — full transcript including the new user line.
   - `state` — the encrypted blob saved from the previous turn (omit on turn 1).
   - `additional_data` — per-caller variables that the agent's prompt
     templates use as `{{variable}}`. Includes a reserved `sip_endpoint` key
     (the user's phone number) shared with voice — voice's DSL populates the
     same name from `$this.job.endpoint`, so a prompt written for voice using
     `{{sip_endpoint}}` works unchanged on SMS. Add channel-specific extras
     like `toNumber` or CRM ids alongside it. Resent every turn so updated
     values (enriched CRM data, locale, …) reach the prompt mid-conversation.
5. Service persists the new assistant message(s), the new `state`, and
   `chat_id` / `call_id`.
6. Service aggregates every assistant turn that has `content` (in order) and
   sends them as one SMS via the Twilio REST API — `from` = the original `To`,
   `to` = the original `From`.
7. If `is_final === true` the session is closed; the **next** inbound SMS from
   the same `(From, To)` pair starts a fresh chat.

Returning a `200 OK` with empty body to Twilio is fine — the reply goes out as a
separate REST call. This decouples Twilio's 15-second TwiML timeout from
Blackbox latency.

## What you must persist

Two tables are enough for a working integration. SQL columns shown for
PostgreSQL; the sample defaults to an in-memory store you can swap out.

### `sms_chat_sessions`

| Column         | Type          | Notes                                            |
|----------------|---------------|--------------------------------------------------|
| `id`           | `uuid` PK     | Your row id.                                     |
| `phone_number` | `text`        | E.164 `From` value from Twilio.                  |
| `to_number`    | `text`        | E.164 `To` value (which Twilio line was reached).|
| `agent_id`     | `text`        | Blackbox agent id driving this conversation. Picked by `agentSelector.js` on creation and frozen for the session's lifetime. |
| `state`        | `text`        | Latest encrypted `state` returned by Blackbox.   |
| `chat_id`      | `text`        | Echoed from Blackbox for log correlation.        |
| `call_id`      | `text`        | Echoed from Blackbox; key for `GET /api/v1/calls/{id}`. |
| `is_final`     | `boolean`     | True once Blackbox returned `is_final: true`.    |
| `created_at`   | `timestamptz` |                                                  |
| `updated_at`   | `timestamptz` |                                                  |

Index `(phone_number, to_number) WHERE is_final = false` so each inbound
message resolves an active session in O(1). The `to_number` is part of the
key because the same caller texting a different business line should get a
separate conversation, possibly with a different agent.

### `sms_chat_messages`

| Column        | Type          | Notes                                                            |
|---------------|---------------|------------------------------------------------------------------|
| `id`          | `uuid` PK     |                                                                  |
| `session_id`  | `uuid` FK     | → `sms_chat_sessions.id`.                                        |
| `role`        | `text`        | `user` / `assistant` / `system`.                                 |
| `content`     | `text`        | Plain text. `null` if the message is purely a `tool_calls` turn. |
| `tool_calls`  | `jsonb`       | The bundled `tool_calls` array as returned by Blackbox.          |
| `time`        | `timestamptz` | Real wall-clock time (use the `time` field on `ChatMessageDto`). |
| `provider_id` | `text`        | Twilio `MessageSid` for inbound + outbound messages.             |

On each turn, **reload the messages for the session and rebuild the `messages`
array from scratch** before calling Blackbox. The encrypted `state` is *not* a
substitute for the transcript — Blackbox doesn't store it.

## Things to watch for in production

- **Idempotency.** Twilio retries webhooks on 5xx. Use `MessageSid` as a dedupe
  key — if you've already processed the SMS, return 200 without re-calling
  Blackbox.
- **Concurrent inbound SMS from the same number.** Take a row-level lock on the
  session (`SELECT … FOR UPDATE`) or queue per-phone-number to avoid two
  webhook handlers calling completion with stale state. Whoever loses the race
  will get `STATE_INVALID` (400) and should retry after reading the fresh row.
- **160-char SMS limit.** Twilio auto-splits long messages into segments, but
  each segment is billed. Either constrain the agent's prompt ("keep replies
  under 140 characters") or split deliberately.
- **A single turn can produce multiple user-visible messages.** When the agent
  calls a tool it often emits a "just a sec…" filler *alongside* the tool call
  and then a real answer after the tool response. Both arrive in the same
  response payload — concatenate every assistant message whose `content` is
  non-empty (in order) and deliver as one SMS, otherwise the user only sees
  the filler or only the final reply. Assistant turns that contain *only*
  `tool_calls` (no `content`) are internal and must not be sent.
- **`is_final` is sticky.** Re-sending a finished `state` will return a
  short "conversation ended" reply with `is_final: true` again — Blackbox will
  not resume it. Your store must check `is_final` *before* appending and start
  a new session if true.
- **Errors.** Map Blackbox `STATE_INVALID` to "session corrupted → start fresh".
  Map `UPSTREAM_LLM_ERROR` / `TOOL_FAILED` to a generic apology SMS so the user
  isn't left in silence; the orchestrator may recover on the next turn.
- **Tool calls.** If your agent calls function/webhook/MCP tools, the request
  format requires you to echo back the `tool_calls` array bundled with its
  `response` on the *assistant* turn that produced it. Persist `tool_calls` as
  `jsonb` and round-trip it untouched — do not re-execute tools on your side.
- **`additional_data`.** Pass per-caller variables (CRM id, name, locale) on
  *every* turn. Blackbox merges them into prompt template variables on every
  iteration of the orchestration loop.
- **PII.** Inbound SMS bodies are user-generated and may contain PII. Encrypt
  `content` at rest if your compliance posture requires it; the encrypted
  `state` is already encrypted by Blackbox, but the transcript is yours.
- **Verify the webhook is actually from Twilio.** Every Twilio request carries
  an `X-Twilio-Signature` header — HMAC-SHA1 over the full public URL plus the
  sorted form parameters, keyed by your account auth token. Without verification
  anyone who discovers your endpoint can spoof inbound SMS and burn your
  Blackbox + LLM quota. The sample uses `twilio.webhook({ validate: true })`
  middleware which rejects mismatches with 403. Two pitfalls to avoid: (a) you
  *must* `app.set('trust proxy', true)` so the URL Express reconstructs matches
  the one Twilio signed (otherwise behind ngrok/ELB you'll see `http://localhost`
  and every request will fail validation); (b) if your reverse proxy rewrites
  paths or strips a query string, pass an explicit `url` option to the
  middleware. Keep an `TWILIO_VERIFY=false` escape hatch *only* for local curl
  testing — never enable it in production.
- **Outbound delivery failures.** If the Twilio send fails after Blackbox
  succeeded, the transcript on your side is now ahead of what the user saw.
  Either retry the send (Twilio is idempotent on `MessageSid`) or log and let
  the next inbound message naturally reprompt.

## Running the sample

```bash
cd samples/sms-twilio
cp .env.example .env   # fill in BLACKBOX_API_KEY, AGENT_ID, TWILIO_*
npm install
npm start
```

`BLACKBOX_BASE_URL` defaults to `https://blackbox.dasha.ai` — override only if
you're pointing at staging or a private deployment.

Then point a Twilio number's "A Message Comes In" webhook at
`https://<your-host>/sms/incoming` (use `ngrok http 3000` for local
development). For end-to-end `curl` testing without a Twilio signature, set
`TWILIO_VERIFY=false` — **never** in production.

## Agent selection

Picking which Blackbox agent should answer is its own concern, factored out
into `agentSelector.js`. It runs **once per new session** — once a session
exists, the `agent_id` on the row is reused so the conversation stays coherent
even if routing rules change mid-chat.

The default implementation just returns `process.env.AGENT_ID`. Replace the
body with your own logic (database lookup by `(from, to)` pair, per-line
defaults, A/B routing, …) and keep the `selectAgentId({ from, to })` signature
so `server.js` doesn't need to change. If no agent can be resolved, throw
`NoAgentConfiguredError` and the server will reply with a "this number isn't
configured" SMS instead of silently dropping the message.

## Files

- `server.js`        — Express app: Twilio webhook + outbound Twilio send.
- `agentSelector.js` — Picks the agent id for a new `(from, to)` SMS pair.
- `blackbox.js`      — Thin client for `POST /api/v1/text-chat/completion`.
- `store.js`         — In-memory session + message store (swap for Postgres).
- `.env.example`     — All required environment variables.
