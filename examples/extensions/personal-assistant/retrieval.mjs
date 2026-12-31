import { terms, indexStyle, exactIndexTerm } from './store.mjs';
import { coverageOrder, identifiers, matchingKeys, memoryKeyText } from './precision.mjs';
import { observedAt, memoryIdentity, applicability } from './memory-context.mjs';
export const norm = s => s.normalize('NFKC').toLocaleLowerCase('en-US');
const stop = new Set(['用户','个人','我的','你的','我是','你是','我想','请问','这个','那个','一下','什么','多少','是否','知道','关于','现在','之前','记录','记忆','请帮','帮我','the','what','about','does','this','that','user','please','with','have','from']);
export const words = s => terms(s).filter(w=>!stop.has(w) && [...w].length>=2);
export const ftsTerms = terms => terms.length<=96 ? terms : [...terms.slice(0,48),...terms.slice(-48)];
export function queryPlan(query) {
  const value=norm(query), expanded=[];
  const age=/(?:年龄|多少岁|几岁|多大|出生|how old|\bage\b|birth)/i.test(value);
  const specialty=/(?:专业|学科|教什么|研究方向|\b(?:majors?|specialt(?:y|ies)|disciplines?)\b)/i.test(value);
  const identity=/(?:我是谁|我叫什么|我的名字|称呼我|my name|who am i)/i.test(value);
  if(age) expanded.push('年龄','岁','出生','age','born');
  if(specialty) expanded.push('专业','学科','教授','教师','教学','研究','major','discipline');
  if(identity) expanded.push('姓名','名字','称呼','name');
  return {value,terms:words(value),expanded,contexts:applicability(value),profile:/(?:对我的了解|了解我|关于我|我的背景|know about me|(?:用户|主人).*(?:背景|习惯|偏好))/.test(value)};
}
// Only a whole profile request can widen a dedicated query to all personal
// facts. A substring like “关于我们的项目” is not a request for a biography.
export function profileIntent(query) {
  return /^(?:请(?:你)?|帮我)?(?:总结一下|总结|看看|查看|展示|列出|说说|介绍一下)?(?:我的(?:个人)?档案|我的(?:个人)?背景|我的个人画像|你对我的了解(?:有哪些|有多少)?|你对我了解(?:多少|哪些|有多少|些什么)|你了解我(?:多少|哪些|吗)?|你知道关于我的哪些事|what do you know about me|my profile)[吗呢?？。.!！]*$/iu.test(query.trim());
}
export const defaultStyle = indexStyle;
// Every matched candidate is scored before authorization; only a bounded
// window of the best candidates is prefetched and validated at a time.
export const recallWindow = 24;
export function retrieve(assistant, session, query, limit=8, automatic=false, fts, options={}) {
  const plan=queryPlan(query), valid=assistant.learning.validator(), projects=assistant.snapshot().projects;
  const exact=options.keys ?? [...new Set(identifiers(plan.value))], strict=!!options.keys?.length, ranked=[];
  const portrait=assistant.dedicated && !strict && profileIntent(query);
  if(assistant.dedicated && (automatic || portrait)) plan.profile=portrait;
  let rows;
  // unicode61 drops standalone underscores which the existing word matcher keeps.
  if(options.legacy || plan.terms.some(term=>/^_+$/u.test(term)) || typeof assistant.store.recallCandidates !== 'function') rows=assistant.store.activeMemories();
  else {
    const lexical=[...new Set([...plan.terms,...plan.expanded])], lanes=[];
    if(exact.length)lanes.push(exact.map(exactIndexTerm));
    if(!strict) {
      for(let i=0;i<lexical.length;i+=64)lanes.push(lexical.slice(i,i+64));
      const routing=[...plan.contexts.map(key=>'route'+key),...(plan.profile?['routeprofile']:[]),...(automatic?['routestyle']:[])];
      if(routing.length)lanes.push(routing);
    } else if(automatic) lanes.push(['routestyle']);
    try {
      if (lanes.length>1 && assistant.store.recallUnion) rows=assistant.store.recallUnion(lanes);
      else {
        const candidates=new Map();
        for(const lane of lanes) for(const row of assistant.store.recallCandidates(lane,1000,0)) candidates.set(row.id,row);
        rows=[...candidates.values()];
      }
    } catch { rows=assistant.store.activeMemories(); }
  }
  for(const row of rows) {
    if(portrait && (row.scope!=='personal' || row.source.context?.subject!=='user' || !['fact','preference','principle'].includes(row.kind))) continue;
    if(options.accept && !options.accept(row)) continue;
    const c=row.source.context ?? {}, body=memoryKeyText(row);
    const full=norm(body+' '+[...(row.source.aliases ?? []),...(row.source.scenarios ?? [])].join(' '));
    const matchedKeys=matchingKeys(exact,strict ? body : full);
    const style=automatic && defaultStyle(row);
    if(strict && !matchedKeys.length && !(style && row.scope==='personal' && !identifiers(body).length)) continue;
    const set=new Set(words(full));
    const hits=plan.terms.filter(w=>set.has(w));
    const concept=plan.expanded.filter(w=>/\p{Script=Han}/u.test(w) ? full.includes(w) : set.has(w));
    const contexts=applicability(full), applicable=plan.contexts.filter(key=>contexts.includes(key));
    const personal=['user','assistant'].includes(c.subject), broad=plan.profile && personal;
    if(!hits.length && !concept.length && !applicable.length && !broad && !style && !matchedKeys.length) continue;
    const foreign=c.projectId && c.projectId!==session.projectId && !personal;
    if(automatic && foreign) {
      const projectName=c.projectName ?? projects.find(p=>p.id===c.projectId)?.name;
      if(!(projectName && plan.value.includes(norm(projectName))) && !(row.title.length>=4 && plan.value.includes(norm(row.title)))) continue;
    }
    const score=hits.length*3+concept.length*5+applicable.length*4+(broad?5:0)+(style?2:0)+(c.projectId && c.projectId===session.projectId?1:0);
    ranked.push({row,score,style,matchedKeys,observed:observedAt(row)});
  }
  if(fts && plan.terms.length && ranked.length) {
    try {
      const ranks=assistant.store.ftsRanks(ftsTerms(plan.terms),ranked.map(item=>item.row.id));
      for(const item of ranked) if(ranks.has(item.row.id)) item.score+=1/(1+ranks.get(item.row.id)/8);
    } catch { /* Ranking bonus is optional. */ }
  }
  ranked.sort((a,b)=>b.matchedKeys.length-a.matchedKeys.length || b.score-a.score || b.observed-a.observed || a.row.id.localeCompare(b.row.id));
  // A portrait is a projection, not another saved summary. Interleave the
  // ranked categories so that e.g. four hobbies don't hide every preference.
  // Also diversify a single, directly named task when the first page is
  // entirely one kind. Never promote a different subject, scope or topic.
  const group=portrait ? ranked : [];
  if(!portrait && automatic && !exact.length && !options.accept && ranked.length>4 &&
     ranked.slice(0,4).every(item=>item.row.kind===ranked[0].row.kind)) {
    const title=norm(ranked[0].row.title);
    let n=0;
    while(n<title.length && plan.value.includes(title.slice(0,n+1)))n++;
    const task=title.slice(0,n).trim();
    if(task.length>=4)for(const item of ranked.slice(0,recallWindow)) {
      const {row}=item;
      if(row.scope!=='personal' || row.source.context?.subject!=='user' || row.source.context.projectId ||
         !norm(row.title).startsWith(task) || !norm(row.content).includes(task))break;
      group.push(item);
    }
  }
  if(group.length) {
    const counts=new Map();
    for(const item of group){
      item.ordinal=counts.get(item.row.kind)??0;
      counts.set(item.row.kind,item.ordinal+1);
    }
    group.sort((a,b)=>a.ordinal-b.ordinal);
    if(!portrait)ranked.splice(0,group.length,...group);
  }
  const chosen=[],seen=new Set(),covered=new Set(),window=options.window===12?12:recallWindow;
  let styles=0;
  function* candidates() {
    for(let offset=0;offset<ranked.length;offset+=window) {
      const batch=ranked.slice(offset,offset+window);
      valid.prefetch?.(batch.map(item=>item.row));
      yield* batch;
    }
  }
  const ordered=strict&&exact.length>1 ? coverageOrder(candidates(),covered,item=>item.matchedKeys) : candidates();
  for(const item of ordered) {
    const r=item.row,key=memoryIdentity(r);
    if((seen.has(key) && !(strict && item.matchedKeys.some(key=>!covered.has(key))))
        || (item.style && !item.matchedKeys.length && styles>=2 && !plan.terms.some(w=>words(r.title+' '+r.content).includes(w)) && !plan.profile)) continue;
    if(!valid(r))continue;
    const admission=options.admit?.(r);
    if(admission==='stop') break;
    if(admission===false)continue;
    for(const key of item.matchedKeys) covered.add(key);
    seen.add(key);chosen.push(r);if(item.style && !item.matchedKeys.length)styles++;
    if(chosen.length>=limit)break;
  }
  return chosen;
}
