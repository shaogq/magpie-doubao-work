// Tests for reading Doubao's quota.
//
// Doubao writes every amount as a string with a thousands separator ("8,500").
// An earlier version passed those straight to Number(), got NaN, and could
// never compute a balance — the panel said 余额待同步 forever, while the
// percentage still showed because used_percent carries no separator.
//
// The fixtures below are the shapes returned by the live API on 2026-12-06.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDoubaoClient} from '../native/doubao-client.mjs';

const ENTRY = {data:{membership_display_name:'免费体验'}};

// The overview as Doubao returns it for the account on this box.
const overview = {
  member_info:{hasActiveSubscription:true,hasEnterpriseSubscription:false},
  window_limit_section:{entitlement_count:0,usage_exhausted:false,window_limit_groups:[
    {feature_group:'monthly_quota',feature_group_name:'',window_limits:[
      {end_time:1798680043543,item_type:1,less_than_one_percent:false,start_time:0,
       total_amount:'7,200',used_amount:'0',used_percent:0,window_type:4}]}]},
  quota_balance_overview:{has_more:true,total_remaining_amount:'12,720',summaries:[
    {category:1,remaining_amount:'7,200',title:'套餐'},
    {category:3,remaining_amount:'5,520',title:'赠送'}]},
  incentive_quota_section:{entitlement_count:10,usage_exhausted:false,window_limit_groups:[
    {feature_group:'doubao_activity_reward_quota',feature_group_name:'活动赠送额度',window_limits:[
      {end_time:1798680404992,item_type:0,less_than_one_percent:false,start_time:0,
       total_amount:'8,500',used_amount:'2,980',used_percent:35,window_type:3}]}]},
};

const quotaOf = async (data, entry = ENTRY) => {
  const client = createDoubaoClient({readDevice:async()=>'fixture-device',fetchImpl:async(raw)=>{
    const u = new URL(raw);
    if (u.pathname === '/alice/commerce/sale/subscription/overview/') return new Response(JSON.stringify({code:0,data}),{headers:{'Content-Type':'application/json'}});
    if (u.pathname === '/alice/commerce/sale/subscription/entry/config/') return new Response(JSON.stringify({code:0,...entry}),{headers:{'Content-Type':'application/json'}});
    if (u.pathname === '/alice/user/launch') return new Response(JSON.stringify({data:{assistant_bot_id:'bot'}}),{headers:{'Content-Type':'application/json'}});
    throw Error('unexpected path ' + u.pathname);
  }});
  return client.quota({cookieHeader:'sessionid=fixture'}, {});
};

test('带千分位逗号的金额被读成数字，余额算得出来',async()=>{
  const view = await quotaOf(overview);
  const byLabel = Object.fromEntries(view.windows.map(w => [w.label,w]));
  const monthly = byLabel['每月'];
  assert.equal(monthly.used, 0);
  assert.equal(monthly.amount, 0);
  assert.equal(monthly.limit, 7200);
  // the balance is the whole point: it used to be unreadable
  assert.equal(byLabel['赠送'].balance, 5520);
  assert.equal(byLabel['套餐'].balance, 7200);
  assert.equal(byLabel['剩余总额'].balance, 12720);
});

test('面板上显示的余额文案是算出来的数，不是「余额待同步」',async()=>{
  const view = await quotaOf(overview);
  const text = view.windows.map(w => w.label + ' ' + w.view).join(' | ');
  assert(!text.includes('余额待同步'), '余额不应再显示为待同步：' + text);
  assert(text.includes('剩 5,520'), text);
  assert(text.includes('剩 12,720'), text);
});

test('没有余额总览时退回按窗口算奖励额度',async()=>{
  const {quota_balance_overview,...rest} = overview;
  const view = await quotaOf(rest);
  const bonus = view.windows.find(w => w.label === '奖励额度');
  assert.ok(bonus, '应有奖励额度一行');
  assert.equal(bonus.balance, 8500 - 2980);
});

test('已用完的额度显示为 0 而不是负数',async()=>{
  const data = structuredClone(overview);
  data.quota_balance_overview.summaries = [{category:3,remaining_amount:'0',title:'赠送'}];
  data.quota_balance_overview.total_remaining_amount = '0';
  const view = await quotaOf(data);
  assert.equal(view.windows.find(w => w.label === '赠送').balance, 0);
  assert.equal(view.windows.find(w => w.label === '剩余总额').balance, 0);
});

test('识别不出来的金额不会被当成 0',async()=>{
  const data = structuredClone(overview);
  data.quota_balance_overview.summaries = [{category:3,remaining_amount:'待定',title:'赠送'}];
  const view = await quotaOf(data);
  assert(!view.windows.some(w => w.label === '赠送'), '读不出来的那一项不应显示成 0');
});

test('企业账号不显示赠送额度',async()=>{
  const data = structuredClone(overview);
  data.member_info.hasEnterpriseSubscription = true;
  data.enterprise_window_limit_section = {entitlement_count:1,usage_exhausted:false,window_limit_groups:[
    {feature_group:'enterprise',feature_group_name:'企业',window_limits:[
      {total_amount:'1,000',used_amount:'100',used_percent:10,window_type:4}]}]};
  const view = await quotaOf(data);
  assert(!view.windows.some(w => ['赠送','套餐','剩余总额'].includes(w.label)), '企业账号不应显示个人的额度分类');
  assert.equal(view.windows[0].limit, 1000);
});
