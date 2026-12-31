import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginBackground } from '../../../../dist/extensions/background.js';
import { SessionStore } from '../../../../dist/history/session-store.js';
import { Assistant, start } from '../shared.mjs';
import activate from '../session.mjs';
import { recall, recallBudget, selectRecall, withMemory } from '../context.mjs';
import { exactLookup } from '../precision.mjs';
import { recentOriginals } from '../history-retrieval.mjs';

test('oversize pastes cannot starve earlier short originals or reload their first page',()=>{
  const starts=[];
  const api={status:()=>({includedIds:['a']}),latestUser:()=> '12',entry:(_,id,key,offset)=>{
    if(!offset)starts.push(key);
    const body=key==='1'?'记得我的临时编号 HX-231': '文'.repeat(13000);
    const text=body.slice(offset,offset+4000),nextOffset=offset+text.length;
    return {id:key,previousId:+key>1?String(+key-1):null,role:'user',text,offset,nextOffset,more:nextOffset<body.length};
  }};
  const assistant={dedicated:true,conversationId:()=> 'a',learning:{config:()=>({enabled:true,grantId:'g'})},services:{background:api},store:{state:()=>undefined,profile:()=>({assistantId:'a'})}};
  assert.deepEqual(recentOriginals(assistant,'a','编号是什么').map(r=>r.id),['1']);
  assert.equal(starts.length,12);
});

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-exact-'));
  const id = 'exact123', life = new AbortController();
  const history = new SessionStore(path.join(cwd, 'synthetic.jsonl'), { create:{ sessionId:id, cwd } });
  const target = { id, instanceId:id, cwd, kind:'agent', model:'fixture', provider:'fixture', busy:true };
  let capturedIds=[];
  const host = new PluginBackground(path.join(cwd, 'grants.json'), { targets:()=>[target], store:()=>history,
    capturedSource:(_id,index)=>capturedIds[index]??null,
    complete:async()=>{ throw Error('The retrieval test must not call a model'); } }, life.signal);
  const api = host.bind('assistant', life.signal);
  const services = { dataDirectory:cwd, host:{ snapshot:()=>({sessions:[target],projects:[]}) }, conversations:{ get:()=>id }, background:api };
  const manager = start(services), a = manager.assistant;
  t.after(()=>{manager.dispose();life.abort();history.close?.();fs.rmSync(cwd,{recursive:true,force:true});});
  const grant = host.approve('assistant', host.prepare('assistant', {modelSessionId:id,includedIds:[id],excludedIds:[],includeHistory:true,dailyCalls:4}));
  a.learning.configure(grant, {modelSessionId:id,includedIds:[id],includeHistory:true});
  const tools = new Map(); let live=[];
  const setLive=(...messages)=>{live=messages;};
  activate({list:()=>['session:current-id','conversation:get-messages'],services,
    call:name=>name==='conversation:get-messages'?live:id,bus:{onPipe(){}},advise(){},agent:{
    registerTool:tool=>tools.set(tool.name,tool),registerInstruction(){},adviseInstruction(){}
  }});
  const tool = async (name,args)=>{
    const execute=tools.get('assistant_'+name).execute;
    const result=await execute(args);assert.equal(result.isError,false,result.content);
    return JSON.parse(result.content);
  };
  const historyTool = async query=>{
    const text=query+' 本轮请核对历史证据。';
    const turn=await add(text);
    setLive({role:'user',content:text,meta:{treeEntryId:turn}});
    const result=await tool('history_search',{query});
    assert(!result.items.some(item=>item.id===turn),'current user question is not an older fact');
    return result;
  };
  const add = async (content,role='user')=>(await history.appendMessages([{ role,content }]))[0];
  const remember = async (content, title='物件领取记录')=>{
    const source=await add(content);
    const row=a.remember(id,{title,content,kind:'fact',subject:'user',topic:`fixture-${source}`,quote:content});
    return {source,row};
  };
  return {id,a,api,grant,history,tool,historyTool,add,remember,setLive,setCaptured:(...ids)=>{capturedIds=ids;}};
}
const statuses = result => result.lookup.map(({key,status})=>[key,status]);

test('ordinary and similar history searches exclude only the captured current question',async t=>{
  const f=fixture(t),text='旧码头的值班安排在哪里？';
  const previous=await f.add(text),current=await f.add(text);
  f.setLive({role:'user',content:text,meta:{treeEntryId:current}});
  for(const mode of ['auto','similar']) {
    const rows=await f.tool('history_search',{query:'旧码头',mode});
    assert.deepEqual(rows.map(row=>row.id),[previous]);
  }
});

test('dedicated portrait groups live personal evidence without copying raw history or leaking into unrelated tasks', async t=>{
  const f=fixture(t), query='你对我了解多少？';
  const profile=()=>JSON.parse(recall(f.a,f.id,query));
  const {row}=await f.remember('我的职业是建筑师。','职业');
  for(const [kind,content] of [['principle','打印论文必须匿名'],['preference','我喜欢山地旅行']]) {
    const id=await f.add(content);
    f.a.remember(f.id,{kind,content,title:content,topic:`fixture-${id}`,subject:'user',quote:content});
  }
  await f.add('关于我，这是假设的未确认档案。');
  const result=profile();
  assert.match(result.view,/个人档案/);
  assert.deepEqual(result.items.map(x=>x.kind).sort(),['fact','preference','principle']);
  assert.deepEqual(f.a.search(f.id,'我的个人档案').map(x=>x.id).sort(),result.items.map(x=>x.id).sort());
  assert(!recall(f.a,f.id,'关于我们的项目，介绍快速排序')?.includes('建筑师'));
  assert(!recall(f.a,f.id,'我的个人档案 QA-568 具体编号')?.includes('建筑师'));
  f.a.store.forget(row.id,row.revision);
  assert(!JSON.stringify(profile()).includes('建筑师'));
});

test('task diversity keeps a directly relevant rule but never promotes an unrelated rule',async t=>{
  const f=fixture(t);
  for(const [topic,rule] of [['打印论文','匿名'],['安排出行','无障碍'],['导出报表','脱敏'],['备份照片','加密']]) {
    const content=topic+'必须'+rule;
    const source=await f.add(content);
    const saved=f.a.remember(f.id,{kind:'principle',content,title:topic+'要求',topic:`fixture-${source}`,subject:'user',quote:content});
    for(const color of ['红色','朱红','鲜红','大红'])await f.remember(topic+'使用'+color,topic+'方案'+color);
    const {items}=JSON.parse(recall(f.a,f.id,topic+'使用什么方案'));
    assert(items.some(r=>r.id===saved.id));
    assert(items.every(r=>r.content.includes(topic)));
    assert(items.length<=4 && items.reduce((sum,r)=>sum+JSON.stringify(r).length,0)<=2400);
  }
});

test('a corrected fact updates the portrait and suppresses the old original without deleting history',async t=>{
  const f=fixture(t), {row,source}=await f.remember('我目前住在西湖区。','现住地');
  const content='更正，我目前住在滨江区。';
  await f.add(content);
  f.a.remember(f.id,{title:'现住地',content,kind:'fact',subject:'user',topic:`fixture-${source}`,quote:content,
    memoryId:row.id,revision:row.revision,relation:'revise'});
  assert.match(recall(f.a,f.id,'查看我的个人档案'),/滨江区/);
  assert(!recall(f.a,f.id,'西湖区的现住地')?.includes('西湖区'));
  assert((await f.tool('history_search',{query:'西湖区'})).some(item=>item.id===source));
});

test('precise queries never silently fall back to a near identifier in either search',async t=>{
  const f=fixture(t);
  const {row}=await f.remember('领用单 QA-4821 的物件放在东柜。');
  const query='领用单 QA-4822 的物件放在哪儿？';
  assert.equal(recall(f.a,f.id,query),null);
  assert.deepEqual(f.a.search(f.id,query),[]);
  const stable=await f.tool('memory_search',{query}), history=await f.historyTool(query);
  for(const result of [stable,history]) {
    assert.deepEqual(result.items,[]);
    assert.deepEqual(statuses(result),[['qa-4822','not_returned']]);
  }
  assert((await f.tool('memory_search',{query,mode:'similar'})).some(item=>item.id===row.id));
  assert((await f.tool('memory_search',{query:'物件领用'})).some(item=>item.id===row.id));
});

test('comparison reports the canonical keys in prompt order and uses actual evidence',async t=>{
  const f=fixture(t);
  const {row,source}=await f.remember('领用单 QA-1743 对应绿袋。');
  const other=await f.add('便签工具在版本 v2.7.4 为导出功能修正换行。');
  const query='ＱＡ－１７４３、QA-1744 和便签 v2.7.4 分别有哪些记录？QA-1743 也请核对。';
  const auto=JSON.parse(recall(f.a,f.id,query));
  assert.deepEqual(statuses(auto),[['qa-1743','matched'],['qa-1744','not_returned'],['2.7.4','matched']]);
  assert.deepEqual(new Set(auto.items.map(item=>item.id)),new Set([row.id,other]));
  const memories=await f.tool('memory_search',{query});
  assert.deepEqual(statuses(memories),[['qa-1743','matched'],['qa-1744','not_returned'],['2.7.4','not_returned']]);
  const originals=await f.historyTool(query);
  assert.deepEqual(statuses(originals),[['qa-1743','matched'],['qa-1744','not_returned'],['2.7.4','matched']]);
  assert.deepEqual(new Set(originals.items.map(item=>item.id)),new Set([source,other]));
});

test('a fresh key in a short follow-up is not mixed with the preceding key',async t=>{
  const f=fixture(t);
  await f.remember('单号 TR-529 的材料交给南柜。');
  const original=[{role:'user',content:'请查单号 TR-529'},{role:'assistant',content:'收到'},{role:'user',content:'那么 TR-530 呢？'}];
  assert.equal(withMemory(original,f.a,f.id),original);
});

test('a deleted source, an abandoned branch and revoked access are never fallback evidence',async t=>{
  const f=fixture(t);
  const {source,row}=await f.remember('批次 FY-3173 放在壁柜。');
  const later=await f.add('批次 FY-3174 放在左侧隔层。');
  f.history.setActiveLeaf(source);
  assert.equal(recall(f.a,f.id,'FY-3174'),null);
  assert.deepEqual(f.a.historySearch(f.id,'FY-3174'),[]);
  f.history.setActiveLeaf(later);
  assert((await f.historyTool('FY-3174')).items.some(item=>item.id===later));
  f.a.store.forget(row.id,row.revision);
  await f.add('转述：批次 FY-3173 放在壁柜。');
  assert.equal(recall(f.a,f.id,'FY-3173'),null);
  assert.deepEqual((await f.tool('memory_search',{query:'FY-3173'})).items,[]);
  assert.deepEqual((await f.historyTool('FY-3173')).items,[]);
  f.api.revoke(f.grant);
  assert.equal(recall(f.a,f.id,'FY-3174'),null);
  assert.throws(()=>f.a.historySearch(f.id,'FY-3174'));
});

test('a shared evidence budget covers distinct keys before repeating one',async t=>{
  const f=fixture(t);
  for(let i=0;i<6;i++)await f.remember(`领用单 JM-907 的第 ${i+1} 份签收记录已归档。`,`领用单第 ${i+1} 份`);
  const other=await f.add('维修记录 JM-908 的地址是 203.0.113.81:8102。');
  const query='比较 JM-907 和 JM-908 的记录';
  const value=JSON.parse(recall(f.a,f.id,query));
  assert(value.items.some(row=>row.id===other));
  assert(value.items.length<=recallBudget.items);
  assert(value.items.reduce((n,row)=>n+JSON.stringify(row).length,0)<=recallBudget.chars);
  assert.deepEqual(statuses(value),[['jm-907','matched'],['jm-908','matched']]);
  await f.remember('领用单 JM-908 的复核备注是归还后复点。','复核备注');
  assert.deepEqual(statuses(await f.tool('memory_search',{query,limit:2})),[['jm-907','matched'],['jm-908','matched']]);
  const one=await f.tool('memory_search',{query,limit:1});
  assert.equal(one.lookup.filter(item=>item.status==='matched').length,1,'does not claim coverage for an omitted item');
});

test('one source can supply separate excerpts for separate requested keys',async t=>{
  const f=fixture(t);
  const source=await f.add('展厅登记单 PL-819 对应正厅。\n'+ '独立段落，和两条记录无关。'.repeat(32)+'\n资料提交单 PL-820 由接待台保管。');
  const query='比较 PL-819、PL-820';
  const value=JSON.parse(recall(f.a,f.id,query));
  assert.deepEqual(value.items.map(row=>row.id),[source,source]);
  assert.deepEqual(statuses(value),[['pl-819','matched'],['pl-820','matched']]);
  assert.deepEqual(statuses(await f.historyTool(query)),statuses(value));
});

test('exact history finds normalized older evidence and only returns authorized human text',async t=>{
  const f=fixture(t);
  const source=await f.add('资料转交单 ＺＸ－７２０４ 对应西窗。');
  const others=[{role:'assistant',content:'虚构资料转交单 ZX-7204。'},
    {role:'user',content:' [插件任务] 资料转交单 ZX-7204。'},{role:'user',content:'敏感试样，密钥：not-a-real-key；资料转交单 ZX-7204。'}];
  const filler={role:'user',content:'日常盘点，按数量逐项记录。'};
  const fillers=Array.from({length:110},(_,i)=>({role:'user',content:`其他条目 ${i} 对应 ZX-72040，仅供盘点。`}));
  await f.history.appendMessages([...others,...Array.from({length:50},()=>filler),...fillers.slice(0,60)]);
  assert.equal(recall(f.a,f.id,'编号 ZX-7204'),null);
  const beforeQuestion=f.history.getActiveLeaf();
  assert.deepEqual((await f.historyTool('编号 ZX-7204')).items.map(row=>row.id),[source]);
  // Test candidate budget on the branch without the earlier inspection query.
  f.history.setActiveLeaf(beforeQuestion);
  await f.history.appendMessages(fillers.slice(60));
  const bounded=await f.historyTool('编号 ZX-7204');
  assert.equal(bounded.historyLimited,true);
  assert.deepEqual(statuses(bounded),[['zx-7204','not_returned']]);
  assert.deepEqual(bounded.items,[]);
  assert.throws(()=>f.api.searchUserLiterals(f.grant,'unshared',['zx-7204']),/outside/);
  assert.throws(()=>f.api.searchUserLiterals(f.grant,f.id,[' zx-7204']),/Invalid/);
});

test('artificial query and excerpt boundaries do not manufacture a shorter key',async t=>{
  const f=fixture(t);
  const {row}=await f.remember('检索物件 SN-62 的夹子是绿色。');
  await f.add('边界'.repeat(177)+' SN-620 后续片段记录。');
  assert.deepEqual((await f.historyTool('SN-62')).items.map(item=>item.text),['检索物件 SN-62 的夹子是绿色。']);
  for(const suffix of ['0','½','０']) {
    const req=[{role:'user',content:'甲'.repeat(245)+'SN-62'+suffix+'乙'.repeat(700)}];
    const projected=withMemory(req,f.a,f.id);
    if(projected!==req) {
      const payload=JSON.parse(projected[0].content.split('\n')[1]);
      assert(!payload.items.some(item=>item.id===row.id));
      assert(!payload.lookup?.some(item=>item.key==='sn-62'));
    }
  }
});

test('ordinary dates and unsupported addresses are not fabricated into exact keys',()=>{
  assert.deepEqual(exactLookup('回顾一下 2028 年的偏好'),{keys:[],limited:false});
  assert.deepEqual(exactLookup('https://example.invalid/files/item-274').keys,[]);
  assert.deepEqual(exactLookup('2001:db8::2028').keys,[]);
  assert.deepEqual(exactLookup('编号：AB-309 及编号：1201').keys,['ab-309','1201']);
  assert.deepEqual(exactLookup('https://192.0.2.8:8001/health').keys,['192.0.2.8:8001']);
  assert.deepEqual(exactLookup('比较 ID:AB-309、ID:1201 与 ID: 1202').keys,['ab-309','1201','1202']);
});

test('attached labels match in the query and in previously indexed evidence',async t=>{
  const f=fixture(t), {row,source}=await f.remember('登记记录 ID:QL-713 已交设备区。');
  await f.add('另一条登记记录 ID:QL-714 留在前台。');
  for(const query of ['查 ID:QL-713','查 ID: QL-713','查 QL-713']) {
    assert.deepEqual((await f.tool('memory_search',{query})).items.map(item=>item.id),[row.id]);
    assert.deepEqual(JSON.parse(recall(f.a,f.id,query)).items.map(item=>item.id),[row.id]);
    assert.deepEqual(f.a.historySearch(f.id,query).map(item=>item.id),[source]);
  }
});

test('a current proof can contribute an independent key but a superseded proof cannot',async t=>{
  const f=fixture(t);
  const source=await f.add('记录 JC-891 应交给展厅。\n物料 JC-892 在东窗下。');
  const initial=f.a.remember(f.id,{title:'展厅记录',content:'记录 JC-891 应交给展厅。',kind:'fact',subject:'user',topic:'handover',quote:'记录 JC-891 应交给展厅。'});
  const query='比较 JC-891、JC-892';
  const current=JSON.parse(recall(f.a,f.id,query));
  assert(current.items.some(row=>row.id===source && row.content.includes('JC-892')));
  assert.deepEqual(statuses(current),[['jc-891','matched'],['jc-892','matched']]);
  const correction='更正：记录 JC-891 改交保管室。';
  await f.add(correction);
  f.a.remember(f.id,{title:'展厅记录',content:correction,kind:'fact',subject:'user',topic:'handover',quote:correction,
    memoryId:initial.id,revision:initial.revision,relation:'revise'});
  const revised=JSON.parse(recall(f.a,f.id,query));
  assert(!revised.items.some(row=>row.id===source));
  assert.deepEqual(statuses(revised),[['jc-891','matched'],['jc-892','not_returned']]);
});

test('a hot literal cannot exhaust the older evidence slot for a different key',async t=>{
  const f=fixture(t);
  const old=await f.add('材料清单 ME-819 由入库台保管。');
  await f.history.appendMessages(Array.from({length:120},(_,i)=>({role:'user',content:`领用单 ME-818 第 ${i+1} 份复核记录。`})));
  const response=await f.historyTool('比较 ME-818 和 ME-819');
  assert.deepEqual(statuses(response),[['me-818','matched'],['me-819','matched']]);
  assert(response.items.some(item=>item.id===old));
});

test('compound inventory codes do not prove a shorter code',async t=>{
  const f=fixture(t);
  const {row,source}=await f.remember('资产 LAB-12__R2 存在蓝色箱内。');
  assert.deepEqual(f.a.search(f.id,'资产 LAB-12'),[]);
  assert.equal(recall(f.a,f.id,'资产 LAB-12'),null);
  assert.deepEqual(f.a.historySearch(f.id,'资产 LAB-12'),[]);
  assert.deepEqual(f.a.search(f.id,'LAB-12__R2').map(item=>item.id),[row.id]);
  assert.deepEqual(f.a.historySearch(f.id,'LAB-12__R2').map(item=>item.id),[source]);
});

test('a numeric work-order key cannot match a warranty year',async t=>{
  const f=fixture(t);
  await f.remember('保修到 2025 年，填写凭证时请使用蓝笔。');
  const {row,source}=await f.remember('工单 2025 已结单，送到服务台。');
  assert.deepEqual(f.a.search(f.id,'工单 2025').map(item=>item.id),[row.id]);
  assert.deepEqual(f.a.historySearch(f.id,'工单 2025').map(item=>item.id),[source]);
  assert.deepEqual(JSON.parse(recall(f.a,f.id,'工单 2025')).items.map(item=>item.id),[row.id]);
});

test('the derived index and exact verifier recognize the same attached labels',async t=>{
  const f=fixture(t);
  const {row}=await f.remember('设备标签 MãID:AB12 已登记在样品册。');
  assert.deepEqual(f.a.search(f.id,'AB12').map(item=>item.id),[row.id]);
});

test('an uncaptured live question must not hide the latest captured evidence',async t=>{
  const f=fixture(t);
  const evidence=await f.add('领用单 RK-418 放在东柜。');
  const query='RK-418 放在哪儿？';
  f.setLive({role:'user',content:query});
  const running=await f.tool('history_search',{query});
  assert.deepEqual(statuses(running),[['rk-418','matched']]);
  assert.deepEqual(running.items.map(row=>row.id),[evidence]);
  // After capture, the same actual query is excluded even if a synthetic
  // checkpoint placeholder follows it or the kernel lacks a tree-entry tag.
  const captured=await f.add(query);
  await f.add('[Context checkpoint] 合成历史占位。');
  f.setCaptured(captured);
  f.setLive({role:'user',content:query},{role:'user',content:'[Context checkpoint] 合成历史占位。'});
  assert.deepEqual((await f.tool('history_search',{query})).items.map(row=>row.id),[evidence]);
  assert.notEqual(captured,evidence);
});

test('identical consecutive inputs use captured positions, not text identity',async t=>{
  const f=fixture(t),text='领用单 RK-418 放在东柜；核对历史记录。';
  const previous=await f.add(text), answer=await f.add('已核对。','assistant');
  const messages=[{role:'user',content:text},{role:'assistant',content:'已核对。'},{role:'user',content:text}];
  f.setLive(...messages);f.setCaptured(previous,answer);
  assert.deepEqual((await f.tool('history_search',{query:'RK-418'})).items.map(row=>row.id),[previous]);
  const captured=await f.add(text);f.setCaptured(previous,answer,captured);
  assert.deepEqual((await f.tool('history_search',{query:'RK-418'})).items.map(row=>row.id),[previous]);
});

test('a candidate longer than the evidence read budget reports an incomplete search',async t=>{
  const f=fixture(t);
  await f.add('甲'.repeat(12000)+'\n展品号 LN-1201 暂放东柜。');
  const response=await f.historyTool('展品号 LN-1201');
  assert.deepEqual(statuses(response),[['ln-1201','not_returned']]);
  assert.equal(response.historyLimited,true);
});

test('coverage order cannot bring a superseded original back ahead of its correction',()=>{
  const order={id:'receipt',title:'活动单 AX-410',content:'签收已完成。',kind:'fact',source:{}};
  const updated={id:'updated',title:'活动单 AX-410',content:'展板改送南厅。',kind:'fact',source:{refs:[{id:'correction',conversationId:'local'}]}};
  const stale={sourceId:'previous',text:'AX-410 的展板送北厅，清单 BX-620 由前台保管。',at:1};
  const selected=selectRecall([order,updated],[stale],recallBudget,row=>row===updated?['correction','previous']:[],null,'local',['ax-410','bx-620']);
  assert.deepEqual(selected.items.map(row=>row.id),['receipt','updated']);
});

test('same wording in separate orders cannot remove the only proof of a distinct key',()=>{
  const stable={id:'first',title:'领用单 AB-123',content:'这批展览物件统一放在东侧储物柜。',kind:'fact',source:{}};
  const original={sourceId:'second',text:'领用单 AB-124：这批展览物件统一放在东侧储物柜。',at:1};
  const selected=selectRecall([stable],[original],recallBudget,()=>[],null,'local',['ab-123','ab-124']);
  assert.deepEqual(selected.items.map(row=>row.id),['first','second']);
});

test('a supported long key spanning the excerpt cut is returned whole',async t=>{
  const f=fixture(t), key='ARCH-'+'1234567890'.repeat(8);
  const source=await f.add('甲'.repeat(279)+' '+key+' 归入东柜。');
  const response=await f.historyTool(key);
  assert.deepEqual(statuses(response),[[key.toLowerCase(),'matched']]);
  assert(response.items.some(row=>row.id===source&&row.text.includes(key)));
  assert(JSON.parse(recall(f.a,f.id,key)).items.some(row=>row.id===source&&row.content.includes(key)));
});

test('different titles with the same body can each contribute an exact key',async t=>{
  const f=fixture(t);
  const add=key=>f.a.store.add({title:`领用单 ${key}`,content:'物件放在东柜。',kind:'fact',scope:'personal'},{type:'user'},'active');
  const first=add('QA-8171'),second=add('QA-8172'),query='比较 QA-8171 与 QA-8172';
  for(const result of [JSON.parse(recall(f.a,f.id,query)),await f.tool('memory_search',{query,limit:2})]) {
    assert.deepEqual(new Set(result.items.map(item=>item.id)),new Set([first.id,second.id]));
    assert.deepEqual(statuses(result),[['qa-8171','matched'],['qa-8172','matched']]);
  }
});

test('a short stable candidate fills the budget after multiple longer candidates do not fit',async t=>{
  const f=fixture(t);
  const add=(title,content)=>f.a.store.add({title,content,kind:'fact',scope:'personal'},{type:'user'},'active');
  add('盘点对照 AA-101 AA-102','主要盘点。'+'甲'.repeat(1900));
  for(let i=0;i<5;i++)add('盘点对照 BB-202',`长附录第 ${i} 份。`+'乙'.repeat(750));
  const good=add('BB-202','已入库。');
  const result=JSON.parse(recall(f.a,f.id,'盘点对照 AA-101、AA-102、BB-202'));
  assert(result.items.some(row=>row.id===good.id));
  assert.equal(result.lookup.find(row=>row.key==='bb-202').status,'matched');
});

test('replacing the key prevents the old claim from returning as automatic fallback',async t=>{
  const f=fixture(t), {row,source}=await f.remember('本次展板领用单号是 AX-410。','展板领用单 AX-410');
  const update='更正：本次展板领用单号改为 BX-620。';await f.add(update);
  f.a.remember(f.id,{title:'展板领用单 BX-620',content:update,kind:'fact',subject:'user',topic:'new-number',quote:update,
    memoryId:row.id,revision:row.revision,relation:'revise'});
  assert.equal(recall(f.a,f.id,'现在还用 AX-410 吗？'),null);
  assert(f.a.historySearch(f.id,'AX-410').some(row=>row.id===source),'explicit historical verification remains possible');
});

test('numeric excerpts retain their labels and cannot promote a bare cut-out number',async t=>{
  const f=fixture(t);
  const a=await f.add('展品 LN-1201 暂放东柜。\n2025\n上面是保修年份。');
  const b=await f.add('工单\n2024 已结单，转交前台。');
  const query='比较 LN-1201、工单 2025 和工单 2024';
  for(const result of [JSON.parse(recall(f.a,f.id,query)),await f.historyTool(query)]) {
    assert.deepEqual(statuses(result),[['ln-1201','matched'],['2025','not_returned'],['2024','matched']]);
    assert.deepEqual(new Set(result.items.map(item=>item.id)),new Set([a,b]));
  }
});

test('quoted current multipart input cannot become original evidence',async t=>{
  const f=fixture(t);
  const parts=[{type:'text',text:'请查询展品'},{type:'text',text:'QA-4821 放在哪里？'}];
  const request=[{role:'user',content:parts}];
  await f.add('请查询展品 QA-4821 放在哪里？');
  assert.equal(withMemory(request,f.a,f.id),request);
  assert.equal(request[0].content,parts);
});

test('keys preserve explicit small numbered orders, tagged IP addresses and version build suffixes',async t=>{
  const f=fixture(t);
  const tiny=await f.remember('工单 42 已结单。');await f.remember('工单 43 还未结单。');
  const address=await f.remember('测试设备 IP:192.0.2.8:65535 已登记。');
  const release=await f.remember('发布制品 v2.7.4+windows 已归档。');
  for (const [query,expected] of [['工单 42',tiny],['192.0.2.8:65535',address],['2.7.4+linux',null],['2.7.4+windows',release]]) {
    assert.deepEqual(f.a.search(f.id,query).map(row=>row.id),expected?[expected.row.id]:[],query);
    assert.deepEqual(f.a.historySearch(f.id,query).map(row=>row.id),expected?[expected.source]:[],query);
  }
});

test('legacy host candidate validation handles short exact keys without broadening the result',async t=>{
  const f=fixture(t);
  const backup=f.a.services.background;
  f.a.services.background={...backup,searchUserLiterals:undefined,capturedUserSource:undefined};
  const wanted=await f.add('工单 42 已结单。');await f.add('工单 420 对应下一批。');
  const result=f.a.historySearchResult(f.id,'工单 42');
  assert.deepEqual(result.items.map(row=>row.id),[wanted]);
  assert.deepEqual(statuses(result),[['42','matched']]);
  assert.equal(result.historyLimited,true);
});

test('candidate quotas report omissions only when a source was actually skipped',async t=>{
  const f=fixture(t);
  const old=await f.add('登记 QT-301 与 QT-302。');
  await f.history.appendMessages(Array.from({length:8},(_,i)=>({role:'user',content:`QT-301 第 ${i} 次记录。`})));
  const result=f.api.searchUserLiterals(f.grant,f.id,['qt-301','qt-302','qt-303']);
  assert(result.ids.includes(old));assert.equal(result.ids.length,9);
  assert.equal(result.before,null);assert.equal(result.limited,false);
});

test('a topic-complete follow-up still recalls its own ordinary memory after an exact lookup',async t=>{
  const f=fixture(t);
  const {row}=await f.remember('会议纪要保存为 Markdown。','会议纪要的格式');
  await f.remember('领用单 QA-4821 放在东柜。');
  const question={role:'user',content:'那么会议纪要采用什么格式？'};
  const preceding=[{role:'user',content:'先查领用单 QA-4821'},{role:'assistant',content:'收到。'}];
  for(const messages of [[question],[...preceding,question]]) {
    const request=withMemory(messages,f.a,f.id);
    assert.notEqual(request,messages);
    assert(JSON.parse(request.at(-1).content.split('\n')[1]).items.some(item=>item.id===row.id));
  }
});

test('generated task turns do not hide the preceding human source',async t=>{
  const f=fixture(t),text='领用单 RK-418 放在东柜。';
  const evidence=await f.add(text), reply=await f.add('收到。','assistant');
  f.setCaptured(evidence,reply);
  f.setLive({role:'user',content:text},{role:'assistant',content:'收到。'},
    {role:'user',content:'[插件任务 / Plugin task: 当日复核]\n请查 RK-418。'});
  assert.deepEqual((await f.tool('history_search',{query:'RK-418'})).items.map(item=>item.id),[evidence]);
});

test('capture positions ignore bridge-filtered internal notes',async t=>{
  const f=fixture(t),claim='设备编号 RK-418 放在东柜。',text='帮我查 RK-418。';
  const previous=await f.add(claim), current=await f.add(text);
  f.setCaptured(previous,current); // bridge.snapshot excludes isSystemNote before capture
  f.setLive({role:'user',content:'内部占位',isSystemNote:true},{role:'user',content:claim},{role:'user',content:text});
  assert.deepEqual((await f.tool('history_search',{query:'RK-418'})).items.map(item=>item.id),[previous]);
});

test('only an actual elliptical English follow-up inherits the preceding exact key',async t=>{
  const f=fixture(t);
  const {row:notes}=await f.remember('Use Markdown for meeting notes.','Meeting notes format');
  const {row:order}=await f.remember('Exhibit order QA-4821 is kept in the east cabinet.','Exhibit order QA-4821');
  const preceding=[{role:'user',content:'Check exhibit order QA-4821'},{role:'assistant',content:'Okay.'}];
  const q=text=>JSON.parse(withMemory([...preceding,{role:'user',content:text}],f.a,f.id).at(-1).content.split('\n')[1]);
  assert(q("What about this week's meeting notes format?").items.some(row=>row.id===notes.id));
  assert(q('What about that?').items.some(row=>row.id===order.id));
  assert(q('What about that, then?').items.some(row=>row.id===order.id));
  assert(q('在哪儿呢？').items.some(row=>row.id===order.id));
});
