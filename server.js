// Express app that bridges Twilio SMS <-> Blackbox text-chat.
//
// Twilio webhook contract:
//   POST /sms/incoming  (application/x-www-form-urlencoded)
//     From         E.164 sender phone number
//     To           E.164 recipient (your Twilio number)
//     Body         the SMS text
//     MessageSid   Twilio's unique id for this inbound message
//
// We respond 200 immediately. The reply is sent as a *separate* outbound
// Twilio REST call so we don't have to fit Blackbox's response inside Twilio's
// 15-second TwiML window.

require('dotenv').config();
const express = require('express');
const twilio = require('twilio');

const { completion } = require('./blackbox');
const store = require('./store');
const { selectAgentId, NoAgentConfiguredError } = require('./agentSelector');

const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const app = express();

// Trust X-Forwarded-* headers so req.protocol/req.get('host') reflect the
// PUBLIC URL Twilio actually hit (ngrok, ELB, Cloudflare, etc.). The signature
// is computed over that exact URL — if Express sees `http://localhost:3000`
// instead of `https://your.ngrok.io`, validation will fail.
app.set('trust proxy', true);

app.use(express.urlencoded({ extended: false })); // Twilio sends form-encoded.

// Verify the X-Twilio-Signature header on every inbound webhook. Without this,
// anyone who finds your public URL can spam fake SMS into the bridge and burn
// Blackbox + LLM quota under your tenant. twilio.webhook() validates against
// process.env.TWILIO_AUTH_TOKEN and returns 403 on mismatch.
//
// Gotchas:
//   - The signed URL is the FULL public URL including query string. If you put
//     this server behind a path-rewriting proxy, pass an explicit `url` option.
//   - For local testing without ngrok you can disable validation, but never in
//     production. We toggle via env so the default is "verify".
const verifyTwilio = process.env.TWILIO_VERIFY === 'false'
  ? (_req, _res, next) => next()
  : twilio.webhook({ validate: true, authToken: TWILIO_AUTH_TOKEN });

app.post('/sms/incoming', verifyTwilio, async (req, res) => {
  const { From: from, To: to, Body: body, MessageSid: providerId } = req.body;
  if (!from || !providerId) {
    res.status(400).send('missing From / MessageSid');
    return;
  }

  // ACK Twilio immediately. Even if processing fails we don't want a retry
  // storm — we've already deduped on MessageSid below.
  res.status(200).end();

  // Idempotency: Twilio retries on 5xx. If we've already handled this Sid,
  // drop the duplicate. (For 200-respond-then-fail crashes you'd want a more
  // durable dedupe — e.g. an INSERT on a unique provider_id column.)
  if (store.hasSeenProviderId(providerId)) {
    console.log(`[sms-in] duplicate MessageSid=${providerId} from=${from} — ignored`);
    return;
  }
  store.markProviderIdSeen(providerId, null);

  try {
    await handleInboundSms({ from, to, body: body || '', providerId });
  } catch (err) {
    console.error('[sms-in] handler failed:', err);
    // Best-effort apology so the user isn't left in silence. Reply from the
    // same Twilio number the user texted (`to`), not a hardcoded sender.
    await sendSms({ from: to, to: from, body: "Sorry, something went wrong on our end. Please try again in a moment." })
      .catch(e => console.error('[sms-out] apology send failed:', e));
  }
});

async function handleInboundSms({ from, to, body, providerId }) {
  // 1. Resolve or create a session keyed by the (from, to) pair. The "to"
  //    matters because one tenant may run multiple Twilio numbers backed by
  //    different agents — a customer texting the sales line and the support
  //    line should get two independent conversations.
  //    `is_final === true` sessions are NOT resumed — the next SMS starts fresh.
  let session = store.findActiveSessionByPhone(from, to);
  if (!session) {
    // No active session for this pair — pick an agent. The selector consults
    // its (from, to) -> agentId table, then a per-line default, then the env
    // fallback. The chosen agent_id is then frozen on the session row so the
    // conversation stays coherent even if routing rules change mid-chat.
    let agentId;
    try {
      agentId = selectAgentId({ from, to });
    } catch (err) {
      if (err instanceof NoAgentConfiguredError) {
        console.error(`[session] ${err.message}`);
        await sendSms({ from: to, to: from, body: "Sorry, this number isn't configured to take messages yet." })
          .catch(e => console.error('[sms-out] unconfigured-line notice failed:', e));
        return;
      }
      throw err;
    }
    session = store.createSession({ phoneNumber: from, toNumber: to, agentId });
    console.log(`[session] new session=${session.id} from=${from} to=${to} agent=${agentId}`);
  }

  // 2. Append the inbound user message to the persisted transcript.
  store.appendMessage(session.id, {
    role: 'user',
    content: body,
    time: new Date(),
    providerId,
  });

  // 3. Call Blackbox with the full transcript + previous encrypted state.
  //    Pass per-caller variables the agent prompt may reference as `{{name}}`:
  //      - `sip_endpoint` — the user's phone number. Reserved key shared with
  //        voice: the runner's DSL sets the same name from `$this.job.endpoint`
  //        for voice calls, so a prompt written for voice (e.g. "you are
  //        calling {{sip_endpoint}}") works unchanged when reused on SMS.
  //      - `toNumber` — the Twilio line that received the SMS. Useful when one
  //        service handles multiple inbound numbers and the prompt needs to
  //        know which line was reached.
  //    additional_data is snapshotted into the encrypted state on turn 1, but
  //    we still resend it every turn — the server re-merges it, which is the
  //    right behavior if anything about the caller changes mid-conversation
  //    (e.g. enriched CRM data lands after turn 2).
  const result = await completion({
    agentId: session.agentId,
    messages: store.transcriptFor(session.id),
    state: session.state, // null on the first turn — the wrapper omits it.
    additionalData: {
      sip_endpoint: from,
      toNumber: to,
    },
  });

  // 4. Persist whatever Blackbox produced this turn — including bundled
  //    tool-call turns (round-tripped untouched) and the final assistant text.
  for (const m of result.messages) {
    store.appendMessage(session.id, {
      role: m.role,
      content: m.content ?? null,
      toolCalls: m.tool_calls ?? null,
      time: m.time ? new Date(m.time) : new Date(),
      providerId: null,
    });
  }

  // 5. Persist the fresh encrypted state + ids. Without this, the next turn
  //    will start a brand-new conversation on the Blackbox side.
  store.updateSessionAfterTurn(session.id, {
    state: result.state,
    chatId: result.chat_id,
    callId: result.call_id,
    isFinal: result.is_final,
  });
  console.log(`[turn] session=${session.id} call_id=${result.call_id} is_final=${result.is_final}`);

  // 6. Send the assistant reply back via Twilio. A single turn can produce
  //    MULTIPLE user-visible content lines — typically a "just a sec…" filler
  //    alongside a tool call, followed by the final answer after the tool
  //    response comes back. Both arrive in the same response payload, so we
  //    aggregate every assistant message that has `content` (in order) and
  //    send them as one SMS. Tool-call turns without content are internal.
  const replyText = result.messages
    .filter(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.length > 0)
    .map(m => m.content)
    .join('\n\n');
  if (replyText) {
    // Reply FROM the Twilio number the user texted (session.toNumber) so a
    // customer who texted the support line gets a reply from the support line,
    // not from some hardcoded "default" number on a different line.
    await sendSms({ from: session.toNumber, to: session.phoneNumber, body: replyText });
  } else {
    console.log(`[sms-out] no plain-text assistant content this turn — nothing to send`);
  }
}

// Set SMS_MOCK=true to skip the Twilio REST call and only log the outbound
// payload. Useful for local development without burning Twilio credits, and
// for E2E tests where you assert on log output. Default is real send.
const SMS_MOCK = process.env.SMS_MOCK === 'true';

async function sendSms({ from, to, body }) {
  if (SMS_MOCK) {
    console.log(`[sms-out] MOCK from=${from} to=${to} chars=${body.length} body='${body}'`);
    return { sid: 'MOCK', mocked: true };
  }
  const msg = await twilioClient.messages.create({ from, to, body });
  console.log(`[sms-out] sid=${msg.sid} from=${from} to=${to} chars=${body.length}`);
  return msg;
}

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`SMS bridge listening on :${port}`);
  console.log(`Point your Twilio number's "A Message Comes In" webhook at POST /sms/incoming`);
});
