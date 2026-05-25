// In-memory session + message store. Replace with Postgres (or your DB of
// choice) for production. The shape mirrors the two tables described in the
// README:
//
//   sms_chat_sessions(id, phone_number, agent_id, state, chat_id, call_id, is_final, ...)
//   sms_chat_messages(id, session_id, role, content, tool_calls, time, provider_id)

const crypto = require('node:crypto');

/** sessionId -> session row */
const sessions = new Map();
/** sessionId -> ordered array of message rows */
const messagesBySession = new Map();
/** providerId (Twilio MessageSid) -> sessionId; for idempotency */
const seenProviderIds = new Map();

function uuid() { return crypto.randomUUID(); }

function findActiveSessionByPhone(phoneNumber, toNumber) {
  for (const s of sessions.values()) {
    if (s.phoneNumber === phoneNumber && s.toNumber === toNumber && !s.isFinal) {
      return s;
    }
  }
  return null;
}

function createSession({ phoneNumber, toNumber, agentId }) {
  const row = {
    id: uuid(),
    phoneNumber,
    toNumber,
    agentId,
    state: null,
    chatId: null,
    callId: null,
    isFinal: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  sessions.set(row.id, row);
  messagesBySession.set(row.id, []);
  return row;
}

function appendMessage(sessionId, msg) {
  const arr = messagesBySession.get(sessionId);
  if (!arr) throw new Error(`no session ${sessionId}`);
  const row = { id: uuid(), sessionId, ...msg };
  arr.push(row);
  return row;
}

/** Returns the transcript in the wire shape Blackbox expects. */
function transcriptFor(sessionId) {
  const arr = messagesBySession.get(sessionId) || [];
  return arr.map(m => {
    const out = { role: m.role };
    if (m.content !== null && m.content !== undefined) out.content = m.content;
    if (m.toolCalls) out.tool_calls = m.toolCalls;
    if (m.time) out.time = m.time.toISOString();
    return out;
  });
}

function updateSessionAfterTurn(sessionId, { state, chatId, callId, isFinal }) {
  const s = sessions.get(sessionId);
  if (!s) throw new Error(`no session ${sessionId}`);
  s.state = state;
  s.chatId = chatId;
  s.callId = callId;
  s.isFinal = !!isFinal;
  s.updatedAt = new Date();
  return s;
}

function markProviderIdSeen(providerId, sessionId) {
  seenProviderIds.set(providerId, sessionId);
}
function hasSeenProviderId(providerId) {
  return seenProviderIds.has(providerId);
}

module.exports = {
  findActiveSessionByPhone,
  createSession,
  appendMessage,
  transcriptFor,
  updateSessionAfterTurn,
  markProviderIdSeen,
  hasSeenProviderId,
};
