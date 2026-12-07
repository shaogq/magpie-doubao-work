import {randomUUID} from 'node:crypto';
import {dayTime} from '../native/calendar.mjs';
import {createDoubaoClient} from '../native/doubao-client.mjs';
import {normalizeSession,backupRows,withDeviceContext} from '../native/session.mjs';
import {readDesktopDeviceId} from '../native/desktop-device.mjs';
import {normalizeProviderError} from '../native/protocol.mjs';
import {onFailure,routable,chatRoutable,onChatSuccess} from '../native/account-state.mjs';
import {parseChat} from '../native/completion.mjs';
import {createMemory,turnsOf} from '../native/conversation-memory.mjs';
import {browserSignIn} from './login.mjs';
import {chatResponse,errorResponse} from './response.mjs';

const ID = 'doubaowork';
const API = 'https://www.doubao.com/v1';
const NPM = '@ai-sdk/openai-compatible';
const fail = (status,message,type = 'invalid_request_error') => Object.assign(new Error(message),{status,type});

// DOUBAO_PASTE_SIGNIN
// Pull a Cookie header out of whatever a browser's "Copy as cURL" produced,
// or accept a bare `k=v; k2=v2` string.
function extractCookieHeader(text) {
  if (typeof text !== 'string') return '';
  const t = text.trim();
  if (!t) return '';
  try {
    const obj = JSON.parse(t);
    const candidate = obj?.cookie || obj?.cookieHeader || obj?.session?.cookieHeader;
    if (typeof candidate === 'string' && candidate.includes('=')) return candidate.trim();
  } catch { /* not JSON, keep going */ }
  const quoted = /-H\s+(['"])cookie:\s*([^'"]+)\1/i.exec(t);
  if (quoted) return quoted[2].trim();
  const line = /(?:^|\r?\n)\s*Cookie:\s*([^\r\n]+)/i.exec(t);
  if (line) return line[1].trim();
  if (t.includes('=') && !/\bcurl\b/i.test(t)) return t;
  return '';
}

function requireSessionCookie(header) {
  if (!header) {
    throw fail(400, '没有从粘贴内容里解析出 Cookie 头。请复制完整 cURL 命令，或直接粘贴 sessionid=... 那一串。');
  }
  if (!/(?:^|[;\s])(sessionid_ss|sessionid)=/.test(header)) {
    throw fail(400, '粘贴的 Cookie 里没有 sessionid / sessionid_ss，这不是登录后的 Cookie。请先在自己的浏览器里登录豆包再复制。');
  }
  return header;
}

const freshState = () => ({state:'ready'});

function sessionOf(auth) {
  if (auth?.type !== 'oauth') throw fail(401,'请先登录豆包工作账号。','account_login_required');
  let data;
  try { data = JSON.parse(auth.refresh); } catch { throw fail(401,'豆包登录资料无法读取，请重新登录。','account_login_required'); }
  if (data?.version !== 1 || typeof data.session?.cookieHeader !== 'string')
    throw fail(401,'豆包登录资料版本有误，请重新登录。','account_login_required');
  return data.session;
}

function ready(auth,now) {
  if (routable({...auth.doubao,enabled:true,state:auth.doubao?.state || 'ready'},now)) return;
  const state = auth.doubao?.state;
  const error = normalizeProviderError(state === 'needs_verification' ? {code:710022004} : {},
    {httpStatus:state === 'needs_login' ? 401 : 429});
  if (state === 'needs_verification')
    error.message = '此账号上次请求需要验证，自动签到已暂停。请在豆包官网或客户端完成验证后重新测试模型。';
  if (state === 'needs_login') error.signIn = 'expired';
  error.retryAt = auth.doubao?.retryAt;
  throw error;
}

// A Doubao model carries its own mode rather than a reasoning level: the
// catalog says which one it is (快速 / 专家 / 自动 / 豆包 2.1 Pro / …) and
// whether it is a chat or a work-task model. That is what a caller needs to
// choose between them, so the description says it.
//
// `reasoning` is true because the answer does carry reasoning_content when
// the model thinks — magpie's list uses this to offer the thinking picker.
function describeModel(id, name = id, detail = {}) {
  const parts = [name];
  if (detail.modeName) parts.push(detail.modeName);
  return {id, providerID:ID, name:parts.join(' · '), api:{id,url:API,npm:NPM}, temperature:false,
    capabilities:{temperature:false,reasoning:true,attachment:false,toolcall:true,
      input:{text:true,image:false,audio:false,video:false,pdf:false},
      output:{text:true,image:false,audio:false,video:false,pdf:false}},
  };
}

export function createDoubaoPlugin(input, {readDevice = readDesktopDeviceId,
  doubao = createDoubaoClient({readDevice}), now = Date.now,browserOptions} = {}) {
  const updates = new Map(), active = new Set();
  // The conversations this plugin started, so a continuation can be recognised
  // even though the gateway strips every handle from the request and the reply.
  const memory = createMemory();
  const today = () => dayTime(new Date(now())).day;
  const tomorrow = () => new Date(Date.parse(today()+'T00:00:00+08:00')+86400000).toISOString();
  const prepareSession = (session,options) => doubao.prepareSession
    ? doubao.prepareSession(session,options) : withDeviceContext(session,readDevice);

  async function modelsFor(session,options) {
    if (doubao.modelDetails) {
      const models = await doubao.modelDetails(session,options);
      return Object.fromEntries(Object.entries(models).map(([id,model]) => [id,describeModel(id,model.name,{modeName:model.modeName})]));
    }
    const ids = await doubao.models(session,options);
    return Object.fromEntries(ids.map(id => [id,describeModel(id)]));
  }

  async function updateAuth(auth,getAuth,change) {
    const previous = updates.get(auth.uid) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const current = await getAuth();
      // An old request must leave a replacement sign-in's state intact.
      if (!current || current.access !== auth.access) return false;
      const body = change(current);
      if (body === current) return false;
      await input.client.auth.set({path:{id:ID},body});
      return true;
    });
    updates.set(auth.uid,task);
    try { return await task; }
    finally { if (updates.get(auth.uid) === task) updates.delete(auth.uid); }
  }

  function updateState(auth,getAuth,change) {
    return updateAuth(auth,getAuth,current => {
      const previous = current.doubao || freshState(), next = change(previous);
      return next === previous ? current : {...current,doubao:next};
    });
  }

  async function sessionFor(getAuth,options) {
    const auth = await getAuth(), stored = sessionOf(auth);
    let session;
    try { session = await prepareSession(stored,options); }
    catch (error) {
      options?.signal?.throwIfAborted();
      throw await failed(auth,getAuth,error,randomUUID());
    }
    if (session !== stored) {
      const refresh = JSON.stringify({version:1,session});
      await updateAuth(auth,getAuth,current => current.refresh === refresh ? current : {...current,refresh});
    }
    return {auth,session};
  }

  async function failed(auth,getAuth,error,requestId) {
    const normalized = error?.type ? error : normalizeProviderError(error,{httpStatus:error?.status || 502});
    if (normalized.state) {
      await updateState(auth,getAuth,state => onFailure(state,normalized,{now:now(),requestId}));
      if (normalized.state === 'needs_login') normalized.signIn = 'expired';
    }
    return normalized;
  }

  function enter(auth) {
    if (active.has(auth.uid)) throw fail(429,'此豆包账号正在处理另一请求。','account_busy');
    active.add(auth.uid);
    return () => active.delete(auth.uid);
  }

  async function signIn(raw,{signal} = {}) {
    const session = await prepareSession(normalizeSession(raw),{signal});
    const info = await doubao.identity(session,{signal});
    signal?.throwIfAborted();
    return {type:'success',refresh:JSON.stringify({version:1,session}),access:randomUUID(),expires:0,
      accountId:info.identity,uid:info.identity,name:info.name,doubao:freshState()};
  }

  async function* chat(getAuth,body,{signal,requestId}) {
    const {auth,session} = await sessionFor(getAuth,{signal});
    if (!chatRoutable({...auth.doubao,enabled:true,state:auth.doubao?.state || 'ready'},now())) ready(auth,now());
    const leave = enter(auth);
    let produced = false;
    const turns = body.fullTurns ?? body.turns ?? turnsOf(body.messages ?? []);
    let answered = '';
    try {
      for await (const delta of doubao.chat(session,body,{signal})) {
        signal?.throwIfAborted();
        if (delta.content || delta.tool_calls?.length) produced = true;
        if (delta.content) answered += delta.content;
        if (delta.conversation) {
          // Remember where this conversation lives, together with the turns
          // that led to it: the next request that carries those same turns is
          // a continuation of it.
          memory.remember(auth.uid, delta.conversation, [...turns, {role:'assistant', text:answered}]);
        }
        yield delta;
      }
      signal?.throwIfAborted();
      if (!produced) throw fail(502,'豆包工作未返回文本或工具调用。','upstream_empty_response');
      if (auth.doubao?.state === 'needs_verification' || auth.doubao?.verificationRestored)
        await updateState(auth,getAuth,state => state.state === auth.doubao.state &&
          state.lastRequestId === auth.doubao.lastRequestId ? onChatSuccess(state) : state);
    } catch (error) {
      signal?.throwIfAborted();
      throw await failed(auth,getAuth,error,requestId);
    } finally { leave(); }
  }
  async function fetchRequest(getAuth,url,init) {
    const requestId = 'dw-'+randomUUID();
    let request;
    try {
      request = new Request(url,init);
      const target = new URL(request.url);
      if (target.origin !== 'https://www.doubao.com') throw fail(400,'豆包插件接口地址有误。');
      // The gateway hands the plugin only the fields it knows: it strips
      // unknown response fields and headers, and does not pass request fields
      // the provider contract does not have. It says so itself: "previous_
      // interaction_id is not supported: magpie keeps no interactions. Send the
      // whole conversation in input". So the handle travels inside the
      // conversation the caller sends — a field on an assistant message, which
      // the gateway forwards as-is — and the plugin reads it back from there.
      if (request.method === 'GET' && target.pathname === '/v1/models') {
        const {session} = await sessionFor(getAuth,{signal:request.signal});
        const models = await modelsFor(session,{signal:request.signal});
        return Response.json({object:'list',data:Object.values(models).map(({id,name}) => ({id,name,object:'model',owned_by:ID}))});
      }
      if (request.method !== 'POST' || target.pathname !== '/v1/chat/completions')
        throw fail(404,'豆包插件仅提供 models 和 chat/completions。');
      if (Number(request.headers.get('content-length')) > 262144) throw fail(413,'请求体过大。');
      const text = await request.text();
      if (Buffer.byteLength(text) > 262144) throw fail(413,'请求体过大。');
      let value;
      try { value = JSON.parse(text); } catch { throw fail(400,'JSON 请求格式有误。'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(400,'请提交 JSON 对象。');
      const body = parseChat(value);
      // A continuation of a conversation this plugin started. The gateway
      // strips every handle from the request, so the handle is recognised from
      // the caller's history instead: the same turns, in the same order.
      if (!body.conversation && body.turns?.length) {
        const auth = await getAuth();
        const remembered = memory.match(auth.uid, body.turns);
        if (remembered) {
          body.conversation = remembered;
          // The server holds the turns it already saw; only what came after
          // them is new.
          const held = memory.matchedLength(auth.uid, body.turns);
          body.fullTurns = body.turns;
          body.turns = body.turns.slice(held);
          body.messages = body.messages.filter(m => m.role === 'user').slice(-1);
        }
      }
      return await chatResponse(body,(body,options) => chat(getAuth,body,options),{signal:request.signal,now});
    } catch (error) {
      request?.signal.throwIfAborted();
      return errorResponse(error,requestId);
    }
  }

  return {
    config(config) {
      config.provider ??= {};
      config.provider[ID] = {...config.provider[ID],name:'豆包工作 Doubao Work',npm:NPM,api:API,models:{}};
    },
    provider: {
      id:ID,
      async models(_provider,{auth,signal} = {}) {
        if (!auth) return {};
        try {
          const session = await prepareSession(sessionOf(auth),{signal});
          return await modelsFor(session,{signal});
        } catch (error) {
          if (error?.state === 'needs_login') error.signIn = 'expired';
          throw error;
        }
      },
    },
    auth: {
      provider:ID,
      maxConcurrency:1,
      methods:[{
        type:'oauth',label:'Sign in with an isolated browser',labels:{zh:'独立浏览器登录豆包工作'},
        // Where the user goes to sign in. Upstream opens Doubao's site here.
        // A host that shows the sign-in browser's QR code on a page of its own
        // can point at that page through DOUBAO_SIGNIN_URL; nothing about the
        // host is written into the plugin.
        async authorize() {
          return {url:process.env.DOUBAO_SIGNIN_URL || 'https://www.doubao.com/chat/',method:'auto',opened:true,
            instructions:'在新打开的专用浏览器窗口完成豆包登录。完成官网验证后重新登录可恢复暂停的账号。',
            callback:(_code,{signal} = {}) => browserSignIn(signIn,{signal,browserOptions})};
        },
      },
        {
        // DOUBAO_PASTE_SIGNIN
        type:'oauth',label:'Paste a Cookie header',labels:{zh:'粘贴 Cookie 登录（无需本机浏览器窗口）'},
        async authorize() {
          return {url:'https://www.doubao.com/chat/',method:'code',
            instructions:'在【自己电脑的浏览器】打开 doubao.com 并登录 → 按 F12 → Network(网络) → 刷新页面 → 选一条 www.doubao.com 的请求 → 右键 Copy as cURL(复制为cURL) → 把整段粘贴到这里，会自动提取 Cookie。\n也可以直接粘贴 Cookie 头（sessionid=...; sessionid_ss=...）。\n注意：sessionid 是 HttpOnly，document.cookie 看不到，所以要用「复制为 cURL」。',
            callback: async (pasted,{signal} = {}) => {
              const cookieHeader = requireSessionCookie(extractCookieHeader(pasted));
              return signIn({cookieHeader},{signal});
            }};
        },
      }],
      importFrom:'Choose a Doubao Work account backup (v2 or v3 JSON)',
      importFroms:{zh:'选择豆包工作账号备份 JSON（v2 或 v3）'},
      async import(texts,{signal} = {}) {
        const results = [];
        for (const text of texts) {
          let rows;
          try {
            if (Buffer.byteLength(text) > 524288) throw Error();
            rows = backupRows(JSON.parse(text));
          } catch { results.push({type:'failed',error:'请选择有效的豆包工作账号 JSON，单文件最多 20 个账号、512 KB。'}); continue; }
          for (const row of rows) {
            signal?.throwIfAborted();
            try { results.push(await signIn(row.session,{signal})); }
            catch (error) {
              signal?.throwIfAborted();
              results.push({type:'failed',error:error?.type ? error.message : '豆包账号身份核验未完成，请检查登录及网络。'});
            }
          }
        }
        return results;
      },
      async loader(getAuth) {
        await sessionFor(getAuth);
        return {apiKey:'doubaowork-plugin',baseURL:API,fetch:(url,init) => fetchRequest(getAuth,url,init)};
      },
      async usage(getAuth,_provider,{signal} = {}) {
        const {auth,session} = await sessionFor(getAuth,{signal});
        try {
          const data = await doubao.quota(session,{signal});
          return {plan:data.plan,user:auth.name || auth.accountId,
            windows:data.windows.map(({label,view,...window}) => ({name:label,display:view,...window}))};
        } catch (error) {
          signal?.throwIfAborted();
          const result = await failed(auth,getAuth,error,randomUUID());
          return {error:result.message,signIn:result.state === 'needs_login' ? 'expired' : 'kept'};
        }
      },
      async checkin(getAuth,_provider,{signal} = {}) {
        const {auth,session} = await sessionFor(getAuth,{signal});
        let leave;
        try {
          ready(auth,now());
          leave = enter(auth);
          const day = today(), previous = auth.doubao?.attempt;
          if (previous?.day === day && ['done','claimed'].includes(previous.status)) return {outcome:'done',until:tomorrow()};
          const queryOnly = previous?.day === day && previous.reserved === true;
          const result = await doubao.checkin(session,{signal,queryOnly,
            async reserve() {
              if (queryOnly || today() !== day) throw fail(409,'签到日期或领取状态已变化。');
              const saved = await updateState(auth,getAuth,state => {
                if (state.attempt?.day === day && state.attempt.reserved) throw fail(409,'今日已有领取提交记录。');
                return {...state,attempt:{day,reserved:true,status:'pending'}};
              });
              if (!saved) throw fail(409,'登录状态已变化，请重新查询签到。');
            },
          });
          await updateState(auth,getAuth,state => ({...state,attempt:{day,reserved:state.attempt?.day === day && state.attempt.reserved === true,status:result.status}}));
          const outcome = ['claimed','done','inactive','ineligible'].includes(result.status) ? result.status : 'failed';
          return {outcome,until:tomorrow(),...(outcome === 'failed' ? {message:'签到结果待核对，今日后续操作只回查。'} : {})};
        } catch (error) {
          signal?.throwIfAborted();
          const result = await failed(auth,getAuth,error,randomUUID());
          return {outcome:result.state === 'needs_verification' ? 'captcha' : 'failed',message:result.message};
        } finally { leave?.(); }
      },
    },
  };
}
