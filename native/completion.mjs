import {parseToolOptions} from './tool-calling.mjs';
import {turnsOf} from './conversation-memory.mjs';

const fail = (status, message, type = 'invalid_request_error') =>
  Object.assign(new Error(message), {status, type});

// Reasoning effort is deliberately NOT accepted here.
//
// The Doubao catalog was read live (2026-12-05): none of its 20 models
// carries an effort level — only a `deepThink` number that says which model
// it is (0 quick, 3 expert, 5 Pro, 9 auto, 10001 the rest), plus a mode
// (chat / work task). The official Doubao CLI's `--effort` applies to a
// different set of models; for these it sends `use_deep_think` = the
// catalog's item id. So there is no level to map, and a guessed mapping
// would be worse than none.

// A conversation handle is what lets a later request continue the same
// server-side conversation. Anything missing is simply not continued.
function parseConversation(value) {
  if (value === undefined || value === null) return undefined;
  // The handle travels as a JSON string in the assistant message's `name`
  // field, because that is what the gateway forwards. Accept it either way.
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text.startsWith('{')) throw fail(400, 'conversation 应为 JSON 对象或它的字符串形式。');
    try { value = JSON.parse(text); }
    catch { throw fail(400, 'conversation 字符串不是有效的 JSON。'); }
  }
  if (typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string' ||
      !value.id || value.id.length > 160)
    throw fail(400, 'conversation 需为 {id, sectionId?, messageIndex?}。');
  const index = value.messageIndex;
  if (index !== undefined && !(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0))
    throw fail(400, 'conversation.messageIndex 应为非负整数。');
  return {id: value.id,
    ...(typeof value.sectionId === 'string' && value.sectionId ? {sectionId: value.sectionId.slice(0, 160)} : {}),
    ...(index !== undefined ? {messageIndex: index} : {})};
}

export function parseChat(value) {
  if (typeof value.model !== 'string' || !value.model || value.model.length > 160)
    throw fail(400, '请提供模型 ID。');
  if (value.stream !== undefined && typeof value.stream !== 'boolean')
    throw fail(400, 'stream 应为布尔值。');
  if (value.response_format && value.response_format.type !== 'text' || value.n !== undefined && value.n !== 1)
    throw fail(400, '当前接口支持单路文本与 function 工具。');
  const tools = parseToolOptions(value);
  const streamOptions = value.stream_options;
  if (streamOptions != null && (typeof streamOptions !== 'object' || Array.isArray(streamOptions) ||
      streamOptions.include_usage !== undefined && typeof streamOptions.include_usage !== 'boolean'))
    throw fail(400, 'stream_options.include_usage 应为布尔值。');
  if (!Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 100)
    throw fail(400, '请提供 1–100 条消息。');
  const messages = value.messages.map(message => {
    if (!['system', 'developer', 'user', 'assistant','tool'].includes(message?.role))
      throw fail(400, '消息角色有误。');
    const content = message.content;
    const text = Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')
      ? content.map(part => part.text).join('\n') : content;
    if (typeof text !== 'string' && !(message.role === 'assistant' && content == null && message.tool_calls?.length))
      throw fail(400, '消息正文须为文本，工具调用助手消息可使用 null。');
    const row = {role: message.role, content: text ?? null};
    if (message.tool_calls != null) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls))
        throw fail(400,'tool_calls 须位于助手消息中。');
      row.tool_calls = message.tool_calls.map(call => {
        if (typeof call?.id !== 'string' || !call.id || call.type !== 'function' ||
            typeof call.function?.name !== 'string' || !call.function.name || typeof call.function.arguments !== 'string')
          throw fail(400,'工具调用记录缺少 ID、函数名称或参数字符串。');
        return {id:call.id,type:'function',function:{name:call.function.name,arguments:call.function.arguments}};
      });
    }
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id) throw fail(400,'工具结果缺少 tool_call_id。');
      row.tool_call_id = message.tool_call_id;
    }
    for (const key of ['name','reasoning_content']) if (typeof message[key] === 'string') row[key] = message[key];
    // A conversation handle rides on an assistant message. The gateway forwards
    // the messages as they are and strips anything else, so this is the one
    // place a handle can travel through it. It comes back in the message's
    // `name` field (a JSON string), so the caller can put the whole assistant
    // message back to continue the conversation.
    if (message.conversation !== undefined) {
      row.conversation = parseConversation(message.conversation);
    } else if (typeof message.name === 'string' && message.name.trim().startsWith('{')) {
      try { row.conversation = parseConversation(message.name); }
      catch { /* an ordinary name, not a handle */ }
    }
    return row;
  });
  if (!messages.some(message => message.role === 'user' && message.content.trim()))
    throw fail(400, '至少需要一条非空用户消息。');
  // The handle can arrive two ways: as a top-level `conversation` field (a
  // caller talking to the plugin directly) or on an assistant message (the
  // only way it survives the gateway, which forwards messages as they are).
  const onMessage = [...messages].reverse().find(m => m.role === 'assistant' && m.conversation);
  const resume = value.conversation !== undefined ? parseConversation(value.conversation)
    : onMessage ? onMessage.conversation : undefined;
  // A handle means the caller continues a conversation the server already
  // holds, so the earlier turns are not sent again. The caller is trusted to
  // send a handle for the conversation it is actually continuing — as every
  // provider API that offers continuation does.
  const conversation = resume;
  return {model: value.model, messages, stream: value.stream === true,...tools,
    ...(conversation ? {conversation} : {}),
    // The turns, for recognising a continuation of a conversation the plugin
    // started: the gateway forwards the caller's history verbatim.
    turns: turnsOf(messages),
    ...(streamOptions?.include_usage !== undefined ? {stream_options:{include_usage:streamOptions.include_usage}} : {})};
}

export function completionError(error, requestId) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
  const known = typeof error?.type === 'string';
  const code = error?.upstream_code;
  return {status, body: {error: {
    message: known ? error.message : '豆包工作请求未完成，请检查网关及账号状态。',
    type: known ? error.type : 'upstream_error',
    ...(Number.isSafeInteger(code) ? {code, upstream_code: code} : {}),
    ...(['present','missing'].includes(error?.device_context) ? {device_context:error.device_context} : {}),
    request_id: requestId,
  }}};
}

// Both the HTTP gateway and Magpie consume this encoder with backpressure.
export async function* completionChunks(deltas, body, {requestId, signal, now = Date.now} = {}) {
  const info = {id: 'chatcmpl-' + requestId, created: Math.floor(now() / 1000), model: body.model};
  const chunk = (delta, finish_reason = null) => ({...info, object: 'chat.completion.chunk',
    choices: [{index: 0, delta, finish_reason}],...(body.stream_options?.include_usage ? {usage:null} : {})});
  const event = value => 'data: ' + JSON.stringify(value) + '\n\n';
  let text = '', reasoning = '', size = 0, started = false, usage;
  // Where the conversation continues, so the caller can send the next turn
  // as a follow-up instead of re-sending the whole history.
  let conversation;
  const calls = [];
  for await (const delta of deltas) {
    signal?.throwIfAborted();
    const {usage: nextUsage, conversation: nextConversation, ...rest} = delta;
    if (nextUsage) usage = nextUsage;
    if (nextConversation) conversation = nextConversation;
    if (!Object.keys(rest).length) continue;
    size += (rest.content || '').length + (rest.reasoning_content || '').length;
    if (rest.tool_calls?.length) {
      size += JSON.stringify(rest.tool_calls).length;
      calls.push(...rest.tool_calls.map(({index,...call}) => call));
    }
    if (size > 16 * 1024 * 1024) throw fail(502, '输出超过网关大小限制。', 'upstream_error');
    if (!body.stream) {
      text += rest.content || '';
      reasoning += rest.reasoning_content || '';
      continue;
    }
    if (!started) {
      started = true;
      yield event(chunk({role: 'assistant'}));
    }
    yield event(chunk(rest));
  }
  signal?.throwIfAborted();
  if (!size) throw fail(502, '豆包工作未返回文本或工具调用。', 'upstream_empty_response');
  const finish = calls.length ? 'tool_calls' : 'stop';
  if (body.stream) {
    // The handle rides on the finish frame's `name`, a standard field the
    // gateway forwards — an unknown field would be stripped.
    yield event({...chunk({...(conversation ? {name: JSON.stringify(conversation)} : {})}, finish)});
    if (body.stream_options?.include_usage && usage)
      yield event({...info,object:'chat.completion.chunk',choices:[],usage});
    yield 'data: [DONE]\n\n';
  } else {
    yield {...info, object: 'chat.completion', choices: [{index: 0, message: {role: 'assistant', content: text || (calls.length ? null : ''),
      ...(calls.length ? {tool_calls:calls} : {}),...(reasoning ? {reasoning_content: reasoning} : {}),
      // The handle rides in `name`: it is a standard OpenAI field, so the
      // gateway forwards it, and the caller can put the whole assistant
      // message back to continue the conversation.
      ...(conversation ? {name: JSON.stringify(conversation)} : {})}, finish_reason: finish}],
      ...(usage ? {usage} : {})};
  }
}
