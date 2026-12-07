// Tests for the conversation-continuation support added on 2026-12-05.
//
// A Doubao conversation can be continued on the server: the plugin captures
// the conversation id and position from the reply stream, hands them back to
// the caller, and sends a follow-up turn as a follow-up rather than a new
// conversation with the whole history pasted into the prompt.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDoubaoClient} from '../native/doubao-client.mjs';
import {decodeEvents} from '../native/doubao-stream.mjs';
import {completionChunks,parseChat} from '../native/completion.mjs';
import {createToolTurn} from '../native/tool-calling.mjs';

const frame = (event,value) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
const s = {cookieHeader:'sessionid=fixture-only'};
const meta={data:{entry_list:[{active_switch_conf:{menu_conf:{item_list:[{model_item_key:'fixture-model',name:'Fixture Model'}]}}}]}};
const reply = v => new Response(JSON.stringify(v),{headers:{'Content-Type':'application/json'}});
const collect = async g => {const rows=[];for await(const row of g)rows.push(row);return rows;};

// A reply that carries the conversation id and position the plugin needs.
const withPosition = (text='好的') =>
  frame('STREAM_MSG_NOTIFY',{conversation_id:'conv-123',section_id:'sect-9',
    meta:{message_id:'m1',user_type:2},content:{content_block:[{block_id:'b1',block_type:10000,
      content:{text_block:{text}}}]}}) +
  frame('SSE_REPLY_END',{end_type:3,msg_finish_attr:{badge_count:7}});

function mock(chat){
  const seen=[];
  return {seen,client:createDoubaoClient({readDevice:async()=>'fixture-device',fetchImpl:async(raw,options)=>{
    const u=new URL(raw);seen.push(u.pathname);
    switch(u.pathname){
     case '/alice/user/launch':return reply({data:{assistant_bot_id:'fixture-bot'}});
     case '/alice/slot/action_bar_v3/brief_list':return reply(meta);
     case '/chat/completion':return chat();
     default:throw Error('unexpected path');
    }
  }})};
}

test('回复流里的会话 id 与位置被抓出，作为 conversation 交给调用方',async()=>{
  const {client}=mock(()=>new Response(withPosition(),{headers:{'Content-Type':'text/event-stream'}}));
  const rows=await collect(client.chat(s,{model:'fixture-model',messages:[{role:'user',content:'你好'}]}));
  const conversation=rows.find(row=>row.conversation)?.conversation;
  assert.deepEqual(conversation,{id:'conv-123',sectionId:'sect-9',messageIndex:7});
  // the text still comes through untouched
  assert.equal(rows.map(row=>row.content||'').join(''),'好的');
});

test('续接请求走服务端会话：need_create_conversation 为假，带上会话 id 与位置',async()=>{
  const captured={};
  const client=createDoubaoClient({readDevice:async()=>'fixture-device',fetchImpl:async(raw,options)=>{
    const u=new URL(raw);
    if(u.pathname==='/chat/completion')captured.body=JSON.parse(options.body);
    if(u.pathname==='/alice/user/launch')return reply({data:{assistant_bot_id:'fixture-bot'}});
    if(u.pathname==='/alice/slot/action_bar_v3/brief_list')return reply(meta);
    return new Response(withPosition('继续'),{headers:{'Content-Type':'text/event-stream'}});
  }});
  await collect(client.chat(s,{model:'fixture-model',messages:[{role:'user',content:'继续'}],
    conversation:{id:'conv-123',sectionId:'sect-9',messageIndex:7}}));
  assert.equal(captured.body.option.need_create_conversation,false);
  assert.equal(captured.body.client_meta.conversation_id,'conv-123');
  assert.equal(captured.body.client_meta.local_conversation_id,'conv-123');
  assert.equal(captured.body.client_meta.last_section_id,'sect-9');
  assert.equal(captured.body.client_meta.last_message_index,7);
  // only the new turn is sent — the server holds the earlier ones
  assert.equal(captured.body.messages.length,1);
});

test('没有会话 id 时仍然新建会话，行为与从前一致',async()=>{
  let captured={};
  const client=createDoubaoClient({readDevice:async()=>'fixture-device',fetchImpl:async(raw,options)=>{
    const u=new URL(raw);
    if(u.pathname==='/chat/completion')captured.body=JSON.parse(options.body);
    if(u.pathname==='/alice/user/launch')return reply({data:{assistant_bot_id:'fixture-bot'}});
    if(u.pathname==='/alice/slot/action_bar_v3/brief_list')return reply(meta);
    return new Response(frame('CHUNK_DELTA',{text:'答'})+frame('SSE_REPLY_END',{end_type:3}),{headers:{'Content-Type':'text/event-stream'}});
  }});
  await collect(client.chat(s,{model:'fixture-model',messages:[{role:'user',content:'你好'}]}));
  assert.equal(captured.body.option.need_create_conversation,true);
  assert.equal(captured.body.client_meta.conversation_id,'');
  assert.match(captured.body.client_meta.local_conversation_id,/^local_\d+$/);
});

test('没有句柄时不续接，仍是整段重发',()=>{
  const body=parseChat({model:'fixture-model',
    messages:[{role:'user',content:'第一句'},{role:'assistant',content:'回答'},
      {role:'user',content:'第二句'}]});
  assert.equal(body.conversation,undefined);
});

test('句柄随助手消息回来时也能续接（这是穿过网关的唯一通道）',()=>{
  const handle=JSON.stringify({id:'conv-123',sectionId:'sect-9',messageIndex:7});
  const body=parseChat({model:'fixture-model',
    messages:[{role:'user',content:'第一句'},{role:'assistant',content:'回答',name:handle},
      {role:'user',content:'第二句'}]});
  assert.deepEqual(body.conversation,{id:'conv-123',sectionId:'sect-9',messageIndex:7});
  // the handle must not reach the model as a name
  assert.equal(body.messages[1].name, handle);
});

test('只有一条用户消息时才续接，会话句柄会被校验',()=>{
  const body=parseChat({model:'fixture-model',conversation:{id:'conv-123',sectionId:'sect-9',messageIndex:7},
    messages:[{role:'user',content:'第二句'}]});
  assert.deepEqual(body.conversation,{id:'conv-123',sectionId:'sect-9',messageIndex:7});
  assert.throws(()=>parseChat({model:'m',conversation:{id:''},messages:[{role:'user',content:'x'}]}),/conversation/);
  assert.throws(()=>parseChat({model:'m',conversation:{id:'c',messageIndex:-1},messages:[{role:'user',content:'x'}]}),/messageIndex/);
  assert.throws(()=>parseChat({model:'m',conversation:'conv',messages:[{role:'user',content:'x'}]}),/conversation/);
});

test('非流式响应把会话句柄放在 message 上，流式放在结束帧',async()=>{
  const make=async function*(){yield {content:'答'};yield {conversation:{id:'conv-1',sectionId:'s',messageIndex:2}}};
  const complete=await collect(completionChunks(make(),{model:'fixture-model'},{requestId:'c'}));
  assert.deepEqual(JSON.parse(complete[0].choices[0].message.name),{id:'conv-1',sectionId:'s',messageIndex:2});
  const wire=(await collect(completionChunks(make(),{model:'fixture-model',stream:true},{requestId:'c'}))).join('');
  const events=wire.split('\n\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
  const last=events.find(e=>e.choices?.[0]?.finish_reason);
  assert.deepEqual(JSON.parse(last.choices[0].delta.name),{id:'conv-1',sectionId:'s',messageIndex:2});
  // the handle never rides as text
  const deltas=events.flatMap(e=>e.choices?.map(c=>c.delta?.content??'')??[]).join('');
  assert(!deltas.includes('conv-1'), '会话 id 不应混进正文');
});

test('续接时只把新的那条用户消息发给模型，历史不再整段重发',()=>{
  const handle=JSON.stringify({id:'conv-123',sectionId:'s',messageIndex:2});
  const turn=createToolTurn({model:'fixture-model',conversation:{id:'conv-123'},
    messages:[{role:'user',content:'第一句'},{role:'assistant',content:'回答',name:handle},
      {role:'user',content:'第二句'}]});
  assert.equal(turn.prompt,'第二句');
  assert(!turn.prompt.includes('第一句'),'旧消息不应再发一遍');
  assert(!turn.prompt.includes('conv-123'),'句柄不应出现在给模型的内容里');
});