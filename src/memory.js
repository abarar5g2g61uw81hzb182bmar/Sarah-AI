/**
 * Simple in-memory conversation history
 * Later we can persist to disk or DB
 */

const conversations = new Map();

export function getHistory(sessionId = 'default') {
  if (!conversations.has(sessionId)) {
    conversations.set(sessionId, []);
  }
  return conversations.get(sessionId);
}

export function addMessage(sessionId = 'default', role, content) {
  const history = getHistory(sessionId);
  history.push({ role, content });

  // Keep last 40 messages to control cost/context
  if (history.length > 40) {
    history.splice(0, history.length - 40);
  }
}

export function clearHistory(sessionId = 'default') {
  conversations.set(sessionId, []);
}

export function getFormattedHistory(sessionId = 'default') {
  return getHistory(sessionId);
}
