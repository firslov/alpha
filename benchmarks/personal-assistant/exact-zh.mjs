import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args=process.argv.slice(2);
const option=name=>args.includes(name)?path.resolve(args[args.indexOf(name)+1]):null;
const root=option('--root')??path.resolve(import.meta.dirname,'../..');
const hostRoot=option('--host-root')??root;
const observeOnly=args.includes('--observe');
const load=(from,file)=>import(pathToFileURL(path.join(from,file)).href);
const cases=JSON.parse(fs.readFileSync(new URL('./exact-zh-holdout.json',import.meta.url),'utf8'));
const addon='examples/extensions/personal-assistant/';
const [{PluginBackground},{SessionStore},{Assistant},{withMemory}]=await Promise.all([
  load(hostRoot,'dist/extensions/background.js'),load(hostRoot,'dist/history/session-store.js'),
  load(root,addon+'shared.mjs'),load(root,addon+'context.mjs')
]);
assert.equal(new Set(cases.map(row=>row.name)).size,cases.length);
const layers=['auto','memory','history'];
const coverage=result=>(result.lookup??[]).map(({key,status})=>[key,status]);

async function runCase(item) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'assistant-exact-zh-'));
  const life=new AbortController(), id='abc123';
  const target={id,instanceId:id,cwd:dir,kind:'agent',provider:'fixture',model:'fixture',busy:true};
  const history=new SessionStore(path.join(dir,'fixture.jsonl'),{create:{sessionId:id,cwd:dir}});
  const host=new PluginBackground(path.join(dir,'grants.json'),{targets:()=>[target],store:()=>history,
    complete:async()=>{throw Error('This benchmark must never run inference');}},life.signal);
  const api=host.bind('assistant',life.signal);
  const a=new Assistant({dataDirectory:dir,conversations:{get:()=>id},host:{snapshot:()=>({sessions:[target],projects:[]})},background:api});
  try {
    const grant=host.approve('assistant',host.prepare('assistant',{modelSessionId:id,includedIds:[id],excludedIds:[],includeHistory:true,dailyCalls:4}));
    a.learning.configure(grant,{modelSessionId:id,includeHistory:true,includedIds:[id]});
    const ids=new Map();
    for(const [label,content] of item.evidence) {
      const [source]=await history.appendMessages([{role:'user',content}]);ids.set(source,label);
      const saved=a.remember(id,{title:'随手笔记',content,quote:content,kind:'fact',subject:'user',topic:`holdout-${label}`});
      assert.equal(saved.state,'active',item.name);ids.set(saved.id,label);
    }
    const [current]=await history.appendMessages([{role:'user',content:item.query}]);
    const req=[{role:'user',content:item.query}], projected=withMemory(req,a,id);
    const automatic=projected===req ? {items:[]} : JSON.parse(projected[0].content.split('\n')[1]);
    const memory=a.searchResult?.(id,item.query,8,item.mode)??{items:a.search(id,item.query,8)};
    const original=a.historySearchResult?.(id,item.query,item.mode,{sourceId:current,text:item.query})??{items:a.historySearch(id,item.query)};
    const outputs={auto:automatic,memory,history:original};
    const expected=[...new Set(item.expect.map(([,label])=>label).filter(label=>label!=='none'))].sort();
    const expectedCoverage=item.expect.map(([key,label])=>[key,label==='none'?'not_returned':'matched']);
    const evidence={};
    for(const layer of layers) {
      const result=outputs[layer];
      const actual=[...new Set(result.items.map(({id})=>ids.get(id)??(id===current?'current-question':'unlabeled')))].sort();
      const perKey=coverage(result);
      // A completely empty automatic recall deliberately adds no prompt.
      const wantCoverage=layer==='auto'&&!expected.length?[]:expectedCoverage;
      evidence[layer]={actual,coverage:perKey,...(item.expect.length ? {
        correct:JSON.stringify(actual)===JSON.stringify(expected),
        reportsKeys:JSON.stringify(perKey)===JSON.stringify(wantCoverage)
      } : {relevant:actual.includes(item.relevant),reportsKeys:perKey.length>0})};
    }
    return {name:item.name,mode:item.mode,expected,expectedCoverage,evidence};
  } finally {a.stop();life.abort();history.close?.();fs.rmSync(dir,{recursive:true,force:true});}
}

const results=[];
for(const item of cases)results.push(await runCase(item));
const precise=results.filter(row=>row.expectedCoverage.length), controls=results.filter(row=>!row.expectedCoverage.length);
const totals=Object.fromEntries(layers.map(layer=>[layer,{
  evidencePass:precise.filter(row=>row.evidence[layer].correct).length,
  keyReportingPass:precise.filter(row=>row.evidence[layer].reportsKeys).length,
  controlRecall:controls.filter(row=>row.evidence[layer].relevant).length
}]));
console.log(JSON.stringify({precise:precise.length,controls:controls.length,totals,results},null,2));
if(!observeOnly) {
  for(const total of Object.values(totals))assert(total.evidencePass===precise.length&&total.keyReportingPass===precise.length);
  assert(controls.every(row=>layers.every(layer=>!row.evidence[layer].reportsKeys)),'do not route natural/similar queries into exact lookup');
}
