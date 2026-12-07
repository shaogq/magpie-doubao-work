// Remembering the server-side conversation, so a continuation survives the
// gateway.
//
// Why this exists: magpie's gateway hands a provider plugin only the fields it
// knows. Measured on this box (2026-12-05): the request reaches the plugin as
// {model, messages, max_tokens, stream, stream_options} — a `conversation`
// field is dropped, and an assistant message keeps only {role, content} (a
// `name` carrying a handle is dropped too). The reply goes back the same way:
// unknown fields and headers are stripped. The gateway says so itself:
// "previous_interaction_id is not supported: magpie keeps no interactions.
// Send the whole conversation in input".
//
// So a handle cannot travel through the gateway at all. What does travel is the
// whole conversation. The plugin therefore remembers the conversation it
// started, keyed by the account, and recognises a continuation by matching the
// caller's history against what it remembers.
//
// The match has to be exact: a wrong match would continue a conversation the
// caller never asked to continue, and the model would answer about something
// else entirely. It matches when the caller's history *starts with* the exact
// turns the plugin remembers (the same roles, the same text, in the same
// order) and then continues past them. A caller that starts a different
// conversation does not match, and is answered the old way.

const MAX_ENTRIES = 64;
const MAX_TURN = 4000;

// The text of a message, whatever shape it arrived in.
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n');
  return '';
}

// The user/assistant turns of a conversation, oldest first.
export function turnsOf(messages) {
  const turns = [];
  for (const message of messages ?? []) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    const text = messageText(message);
    if (!text.trim()) continue;
    turns.push({role: message.role, text: text.slice(0, MAX_TURN)});
  }
  return turns;
}

const sameTurn = (a, b) => a.role === b.role && a.text === b.text;

// A memory of the conversations this plugin started.
export function createMemory() {
  const entries = new Map();
  return {
    // Remember the conversation a reply belongs to, together with the turns
    // that led to it (the caller's turns plus this turn's answer).
    remember(key, handle, turns) {
      if (!key || !handle?.id || !turns?.length) return;
      entries.set(key, {handle, turns: turns.map(t => ({role:t.role, text:t.text}))});
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    },
    // The handle for a continuation of what the caller sent, or nothing.
    //
    // The caller's history must begin with exactly the turns the plugin
    // remembers — same roles, same text, same order — and then go on: the
    // turns after them are the ones the server does not have yet.
    match(key, turns) {
      const entry = entries.get(key);
      if (!entry || !entry.turns.length || !turns?.length) return undefined;
      const remembered = entry.turns;
      if (turns.length <= remembered.length) return undefined;
      for (let i = 0; i < remembered.length; i++) {
        if (!sameTurn(turns[i], remembered[i])) return undefined;
      }
      return entry.handle;
    },
    // How many of the caller's turns the server already holds.
    matchedLength(key, turns) {
      const entry = entries.get(key);
      if (!entry || !entry.turns.length || !turns?.length) return 0;
      for (let i = 0; i < entry.turns.length; i++) {
        if (i >= turns.length || !sameTurn(turns[i], entry.turns[i])) return 0;
      }
      return entry.turns.length;
    },
    forget(key) { entries.delete(key); },
    clear() { entries.clear(); },
    get size() { return entries.size; },
  };
}
