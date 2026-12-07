// Tests for the conversation memory.
//
// The gateway strips every handle from the request and the reply (measured on
// this box: the plugin receives {model, messages, max_tokens, stream,
// stream_options}, and an assistant message keeps only {role, content}). A
// continuation is therefore recognised by the caller's history matching what
// the plugin remembers — exactly, never loosely.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMemory,turnsOf,messageText} from '../native/conversation-memory.mjs';

const KEY = 'uid-1';

test('消息文本从字符串或多段内容里取出来',()=>{
  assert.equal(messageText({role:'user',content:'你好'}),'你好');
  assert.equal(messageText({role:'user',content:[{type:'text',text:'一'},{type:'text',text:'二'}]}),'一\n二');
  assert.equal(messageText({role:'user'}),'');
});

test('只保留用户与助手的轮次，按顺序',()=>{
  const turns = turnsOf([
    {role:'system',content:'系统'},
    {role:'user',content:'第一句'},
    {role:'assistant',content:'回答'},
    {role:'tool',content:'工具结果'},
    {role:'user',content:'第二句'},
  ]);
  assert.deepEqual(turns,[{role:'user',text:'第一句'},{role:'assistant',text:'回答'},{role:'user',text:'第二句'}]);
});

test('记住的会话在同样的历史再次出现时被认出，并给出句柄',()=>{
  const memory = createMemory();
  memory.remember(KEY,{id:'conv-1',sectionId:'s1'},
    [{role:'user',text:'第一句'},{role:'assistant',text:'记住了'}]);
  const continued = memory.match(KEY,[{role:'user',text:'第一句'},{role:'assistant',text:'记住了'},{role:'user',text:'第二句'}]);
  assert.deepEqual(continued,{id:'conv-1',sectionId:'s1'});
  assert.equal(memory.matchedLength(KEY,[{role:'user',text:'第一句'},{role:'assistant',text:'记住了'},{role:'user',text:'第二句'}]),2);
});

test('历史不同就不认：不会续接一个调用方没要求的会话',()=>{
  const memory = createMemory();
  memory.remember(KEY,{id:'conv-1'},[{role:'user',text:'第一句'},{role:'assistant',text:'记住了'}]);
  // a different opening
  assert.equal(memory.match(KEY,[{role:'user',text:'另一句'},{role:'user',text:'第二句'}]),undefined);
  // the same opening but a different answer
  assert.equal(memory.match(KEY,[{role:'user',text:'第一句'},{role:'assistant',text:'别的回答'},{role:'user',text:'第二句'}]),undefined);
  // the same turns in a different order
  assert.equal(memory.match(KEY,[{role:'assistant',text:'记住了'},{role:'user',text:'第一句'},{role:'user',text:'第二句'}]),undefined);
});

test('历史不够长时不认：调用方只发了被记住的那一段，没有新内容',()=>{
  const memory = createMemory();
  memory.remember(KEY,{id:'conv-1'},[{role:'user',text:'第一句'},{role:'assistant',text:'记住了'}]);
  assert.equal(memory.match(KEY,[{role:'user',text:'第一句'},{role:'assistant',text:'记住了'}]),undefined);
});

test('不同账号各记各的',()=>{
  const memory = createMemory();
  memory.remember('a',{id:'conv-a'},[{role:'user',text:'问'},{role:'assistant',text:'答'}]);
  assert.equal(memory.match('b',[{role:'user',text:'问'},{role:'assistant',text:'答'},{role:'user',text:'再问'}]),undefined);
  assert.deepEqual(memory.match('a',[{role:'user',text:'问'},{role:'assistant',text:'答'},{role:'user',text:'再问'}]),{id:'conv-a'});
});

test('记忆条目有上限，旧的先被丢掉',()=>{
  const memory = createMemory();
  for (let i = 0; i < 80; i++)
    memory.remember('k'+i,{id:'conv-'+i},[{role:'user',text:'问'+i},{role:'assistant',text:'答'+i}]);
  assert.ok(memory.size <= 64, '记忆条目不应超过上限');
  assert.equal(memory.match('k0',[{role:'user',text:'问0'},{role:'assistant',text:'答0'},{role:'user',text:'x'}]),undefined);
  assert.deepEqual(memory.match('k79',[{role:'user',text:'问79'},{role:'assistant',text:'答79'},{role:'user',text:'x'}]),{id:'conv-79'});
});

test('没有句柄或没有轮次时不记',()=>{
  const memory = createMemory();
  memory.remember(KEY,null,[{role:'user',text:'问'}]);
  memory.remember(KEY,{id:'c'},[]);
  memory.remember('', {id:'c'},[{role:'user',text:'问'}]);
  assert.equal(memory.size,0);
});
