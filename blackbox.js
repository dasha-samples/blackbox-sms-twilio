// Thin wrapper around POST /api/v1/text-chat/completion.
// One function per turn: pass the full transcript + the previous encrypted
// state, get back new assistant messages, a fresh state, and an is_final flag.

const BASE_URL = process.env.BLACKBOX_BASE_URL || 'https://blackbox.dasha.ai';
const API_KEY = process.env.BLACKBOX_API_KEY;

if (!API_KEY) {
  throw new Error('BLACKBOX_API_KEY must be set.');
}

/**
 * @param {object} args
 * @param {string} args.agentId             Blackbox agent id (uuid).
 * @param {Array}  args.messages            Full transcript including the new user message.
 *                                          Each item: { role, content?, tool_calls?, time? }.
 * @param {string|null} args.state          Encrypted state from the previous turn, or null.
 * @param {object} [args.additionalData]    Prompt-template variables for the agent.
 * @param {boolean} [args.finish]           Set true to end the conversation this turn.
 * @returns {Promise<{messages: Array, state: string, is_final: boolean, chat_id: string, call_id: string}>}
 */
async function completion({ agentId, messages, state, additionalData, finish }) {
  const body = {
    agent: { id: agentId },
    messages,
  };
  if (state) body.state = state;
  if (additionalData) body.additional_data = additionalData;
  if (finish) body.finish = true;

  const res = await fetch(`${BASE_URL.replace(/\/$/, '')}/api/v1/text-chat/completion`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }

  if (!res.ok) {
    const err = new Error(`Blackbox ${res.status}: ${payload.code || 'HTTP_ERROR'} ${payload.message || ''}`);
    err.status = res.status;
    err.code = payload.code;
    err.details = payload.details;
    throw err;
  }
  return payload;
}

module.exports = { completion };
