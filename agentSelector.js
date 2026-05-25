// Picks which Blackbox agent should drive the conversation for a given
// (from, to) SMS pair. Called once per *new* session — existing sessions
// keep the agent_id they were created with so the chat stays coherent even
// if the routing rules change mid-conversation.
//
// This default implementation simply returns process.env.AGENT_ID. Replace
// the body with your own logic — e.g. look up the (from, to) pair in your
// database, route by business line, A/B test new agents, fall back to a
// default — and keep the function signature so server.js doesn't change.

class NoAgentConfiguredError extends Error {
  constructor(from, to) {
    super(`No agent configured for from=${from} to=${to}. Set process.env.AGENT_ID.`);
    this.code = 'NO_AGENT_CONFIGURED';
    this.from = from;
    this.to = to;
  }
}

/**
 * @param {{ from: string, to: string }} args  E.164 phone numbers.
 * @returns {string} Blackbox agent id.
 * @throws {NoAgentConfiguredError} If no agent is configured.
 */
function selectAgentId({ from, to }) {
  if (process.env.AGENT_ID) {
    return process.env.AGENT_ID;
  }
  throw new NoAgentConfiguredError(from, to);
}

module.exports = { selectAgentId, NoAgentConfiguredError };
