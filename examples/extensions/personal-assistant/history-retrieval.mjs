import { DatabaseSync } from 'node:sqlite';
import { forgetCommand, generatedHistory, historyGuard, sensitiveHistory, normalizedClaim } from './forgotten-history.mjs';
import { ftsTerms, norm, words } from './retrieval.mjs';
import { coverageOrder, exactLookup, lookupKeyLength, matchingKeys, precisionKeys, valueTokens, wholeKeySlice } from './precision.mjs';
import { previewText } from './store.mjs';

const maxEntries = 96, maxSourceChars = 12000, maxScannedChars = 120000;
const noise = new Set(['当时','以前','过去','告诉','记得','提到','说过','怎么','如何','哪里','哪个','哪些','有没有','帮忙','能否','可以','应该','是不是','相关','一下','具体','对应','使用','之前']);


export function completeHistory(api, grantId, id, sourceId, needComplete=true) {
  return readOriginal(api,grantId,id,sourceId,api.entry(grantId,id,sourceId,0),needComplete);
}
function readOriginal(api,grantId,id,sourceId,first,needComplete=true) {
  if (first.id!==sourceId || (first.offset??0)!==0 || typeof first.text!=='string') throw Error('历史记录位置不匹配');
  if(!needComplete)return {...first,more:false}; // Only test role and header; caller returns the original page.
  let {text,more,nextOffset} = first;
  while (more && text.length < maxSourceChars) {
    if(nextOffset!==text.length || nextOffset<=0)throw Error('历史记录位置不连续');
    const part=api.entry(grantId,id,sourceId,nextOffset);
    if(part.id!==first.id || part.role!==first.role || part.offset!==nextOffset || !part.text)throw Error('历史记录位置不连续');
    text+=part.text; ({more,nextOffset}=part);
  }
  return {...first,text,more:!!more || text.length>maxSourceChars,nextOffset};
}
export function originalGuard(assistant,id,grantId) {
  return historyGuard(assistant.store,id,ref=>completeHistory(assistant.services.background,grantId,id,ref));
}
export function eligibleOriginal(row,guard) {
  return guard.complete && row.role==='user' && !row.more && !guard.ignored.has(row.id)
    && !generatedHistory.test(row.text.trimStart()) && !forgetCommand.test(row.text.trimStart())
    && !sensitiveHistory.test(row.text) && !guard.matches(row.text);
}
export function recentOriginals(assistant,id,currentText) {
  if (!assistant.dedicated || id!==assistant.conversationId()) return [];
  const c=assistant.learning.config(), api=assistant.services.background;
  if (!c.enabled || !c.grantId || !api?.latestUser || !api.entry) return [];
  const grant=api.status(c.grantId);
  if(grant.includedIds?.length!==1 || grant.includedIds[0]!==id || grant.excludedIds?.includes(id))return [];
  const guard=originalGuard(assistant,id,c.grantId);
  if(!guard.complete)return [];
  let cursor=api.latestUser(c.grantId,id);
  const current=currentText && norm(currentText.trim()), result=[], visited=new Set();
  let scanned=0, paged=0; // Eligible text and continuation work have separate ceilings.
  while (cursor && visited.size<maxEntries && !visited.has(cursor)) {
    visited.add(cursor);
    const first=api.entry(c.grantId,id,cursor,0);
    // Do not request tool, assistant or generated payload continuations.
    if (first.role==='user' && !guard.ignored.has(cursor) && !generatedHistory.test(first.text.trimStart())
      && !(visited.size===1 && current && (first.more ? current.startsWith(norm(first.text)) : current===norm(first.text.trim())))) {
      // Bound continuation reads separately. An incomplete paste is never
      // evidence and must not exhaust the budget for older one-page facts.
      if (!first.more || paged<maxScannedChars) {
        const row=readOriginal(api,c.grantId,id,cursor,first);
        if(first.more)paged+=row.text.length;
        if(!row.more && scanned+row.text.length<=maxScannedChars && eligibleOriginal(row,guard)) {
          scanned+=row.text.length;
          result.push(row);
        }
      }
    }
    cursor=first.previousId;
  }
  return result;
}

export function currentHistorySource(api,grantId,id,turn) {
  if(!turn)return null;
  if(turn.sourceId) {
    try {
      if(api.entry(grantId,id,turn.sourceId,0).role==='user')return turn.sourceId;
    } catch { /* A stale tag must not stand in for an old equal-text source. */ }
    return null;
  }
  if(Number.isSafeInteger(turn.index)) {
    const captured=api.capturedUserSource?.(grantId,id,turn.index);
    if(captured!==undefined)return captured;
  }
  // Older hosts lack the canonical position mapping. Skip the newest user source only when
  // it is actually the input that produced this request, not by recency alone.
  let cursor=api.latestUser?.(grantId,id);
  for(let i=0;cursor&&i<maxEntries;i++) {
    const first=api.entry(grantId,id,cursor,0);
    if(first.role==='user'&&!generatedHistory.test(first.text.trimStart())) {
      const allowed=turn.text?.trim();
      if(!allowed)return null;
      const row=first.more&&allowed.startsWith(first.text)?completeHistory(api,grantId,id,cursor):first;
      return !row.more && row.text.trim()===allowed ? row.id : null;
    }
    cursor=first.previousId;
  }
  return null;
}

export function exactOriginals(assistant,id,query,lookup,turn) {
  const {grantId}=assistant.learning.config(), api=assistant.services.background;
  const guard=originalGuard(assistant,id,grantId);
  if(!guard.complete)return {items:[],historyLimited:true};
  const skip=currentHistorySource(api,grantId,id,turn);
  const ids=new Set(), keys=lookup.keys.filter(key=>key.length<=lookupKeyLength);
  let historyLimited=keys.length!==lookup.keys.length;
  if(typeof api.searchUserLiterals==='function') {
    let before=skip ?? undefined;
    for(let page=0;page<4 && keys.length;page++) {
      const result=api.searchUserLiterals(grantId,id,keys,before);
      for(const source of result.ids)ids.add(source);
      historyLimited ||= result.limited===true;
      if(!result.before)break;
      before=result.before;
      if(page===3) historyLimited=true;
    }
  } else {
    // Older hosts can propose literal matches and recent normalized sources.
    // Neither can bypass the whole-key and source checks below.
    historyLimited=true;
    for(const key of keys)for(const hit of api.search(grantId,id,key))ids.add(hit.id);
    for(const hit of recentOriginals(assistant,id,''))if(matchingKeys(keys,hit.text).length)ids.add(hit.id);
  }
  const originals=[];
  for(const source of ids) {
    if(source===skip || guard.ignored.has(source))continue;
    try {
      const row=completeHistory(api,grantId,id,source);
      if(row.more) { historyLimited=true; continue; }
      if(eligibleOriginal(row,guard) && matchingKeys(lookup.keys,row.text).length) originals.push(row);
    } catch { /* A source unavailable on the active branch is not evidence. */ }
  }
  const items=[], covered=new Set(), seen=new Set();
  const keysOf=row=>matchingKeys(lookup.keys,row.text);
  const ranked=rankHistory(historyDocs(originals,true),query,keys);
  const excerptKeys=new Set(ranked.flatMap(keysOf));
  if(originals.some(row=>keysOf(row).some(key=>!excerptKeys.has(key))))historyLimited=true;
  for(const row of coverageOrder(ranked,covered,keysOf)) {
    // One source can cover keys found in separate excerpts. Otherwise keep
    // the highest ranked excerpt instead of repeating the source.
    const keys=keysOf(row);
    if(seen.has(row.sourceId) && !keys.some(key=>!covered.has(key)))continue;
    if(items.length>=12){historyLimited=true;break;}
    items.push({id:row.sourceId,at:row.at,role:'user',text:row.text});seen.add(row.sourceId);
    for(const key of keys)covered.add(key);
  }
  return {items,...(historyLimited?{historyLimited:true}:{})};
}
function snippets(text,exact) {
  const values=[], overlap=exact ? lookupKeyLength+24 : 64;
  // In exact mode a label and its number may straddle a line break.
  for(const sentence of exact?[text]:text.split(/(?<=[。！？!?；;])|\n+/u)) {
    let start=0;
    while(start<sentence.length) {
      const cut=previewText(sentence.slice(start),360);
      const fragment=wholeKeySlice(sentence,start,start+cut.length).toWellFormed().trim();
      if(fragment)values.push(fragment);
      if(start+cut.length>=sentence.length)break;
      start+=previewText(cut,cut.length-overlap).length;
    }
  }
  return values;
}
export function historyDocs(rows,exact=false) {
  return rows.flatMap(row=>{
    const full=exact?new Set(precisionKeys(row.text,true)):null;
    return snippets(row.text,exact).flatMap((text,index)=>{
      if(full) {
        const fragment=precisionKeys(text,true);
        if(!fragment.length || !fragment.every(key=>full.has(key)))return [];
      }
      return [{id:row.id+':'+index,sourceId:row.id,at:row.at,text}];
    });
  });
}
export function rankHistory(docs,query,keys=exactLookup(query).keys) {
  const plan = ftsTerms(words(query).filter(w=>!noise.has(w)));
  if(keys.length) {
    const ranked=[];
    for(const row of docs) {
      const matched=matchingKeys(keys,row.text);
      if(!matched.length)continue;
      const present=new Set(words(row.text));
      const score=plan.filter(term=>present.has(term)).length;
      ranked.push({...row,score,exactHits:matched.length});
    }
    return ranked.sort((a,b)=>b.exactHits-a.exactHits || b.score-a.score || b.at-a.at || a.id.localeCompare(b.id));
  }
  if(!plan.length || !docs.length)return [];
  const encode=w=>'w'+Buffer.from(w).toString('hex');
  const expr=[...new Set(plan)].map(encode).join(' OR ');
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE hits USING fts5(words); BEGIN');
    const insert=db.prepare('INSERT INTO hits(rowid,words) VALUES(?,?)');
    const cached = new Map();
    const tokenSets=docs.map(({text},i)=>{
      let entry=cached.get(text);
      if(!entry){
        const tokens=new Set(words(text));
        entry={tokens,encoded:[...tokens].map(encode).join(' ')};
        cached.set(text,entry);
      }
      insert.run(i+1,entry.encoded);
      return entry.tokens;
    });
    db.exec('COMMIT');
    const ranked=[];
    for(const row of db.prepare('SELECT rowid,bm25(hits) AS rank FROM hits WHERE hits MATCH ? ORDER BY rank,rowid').all(expr)) {
      const i=row.rowid-1, tokens=tokenSets[i];
      const matched=plan.filter(w=>tokens.has(w));
      if (matched.length < (plan.length<=2 ? 1 : 2)) continue;
      ranked.push({...docs[i],score:row.rank,exactHits:0});
    }
    return ranked.sort((a,b)=>a.score-b.score||b.at-a.at||a.id.localeCompare(b.id));
  } finally { db.close(); }
}
export function alreadyVisible(text,prior) {
  const body=normalizedClaim(text), values=valueTokens(text), known=new Set(valueTokens(prior));
  const shown=normalizedClaim(prior);
  // Merely mentioning a short name or identifier in a question does
  // not supply the earlier answer that consisted only of that value.
  return !!body && values.every(value=>known.has(value)) && (body.length<8?shown===body:shown.includes(body));
}
export function exactNumberMatch(query,text) {
  const {keys}=exactLookup(query);
  return !keys.length || matchingKeys(keys,text).length>0;
}
export function overlapsClaim(a,b) {
  const valuesA=new Set(valueTokens(a)), valuesB=new Set(valueTokens(b));
  if(valuesA.size && valuesB.size && (valuesA.size!==valuesB.size || [...valuesA].some(v=>!valuesB.has(v))))return false;
  const x=normalizedClaim(a),y=normalizedClaim(b);
  if(Math.min(x.length,y.length)>=8 && (x.includes(y)||y.includes(x)))return true;
  const old=new Set(words(a)), next=words(b);
  return Math.min(old.size,next.length)>=4 && next.filter(w=>old.has(w)).length/Math.max(old.size,next.length)>=0.72;
}
