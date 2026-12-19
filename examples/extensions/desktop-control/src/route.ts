import { hazardous, Reobserve, secure, type Control } from './actions.js';
import type { Screen } from './plan.js';
import { caption, conflict, controlKey, inspectSafariFrame, isWebArea, links, normal, page, readable, ready, restricted, safeLink, safari, safariTabs, sameFocus, samePath, type Page } from './safari.js';

export type Hop = {label:string; host:string; expect:string; alternatives?:string[]};
export function publicHost(host:unknown):host is string {
  return typeof host==='string' && host.length<=253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) &&
    !/\.(?:localhost|local|internal|lan|home|arpa|onion|test|example|invalid)$/.test(host);
}
const invalid=():never=>{throw new Reobserve('NAVIGATE needs a Safari link ID and 1–3 exact {label,host,expect} destinations. No input sent.');};
const literal=(s:unknown):s is string=>typeof s==='string' && !!s && s===normal(s) && !/[\p{Cf}\p{Cc}\p{Cs}]/u.test(s);
// Labels are the main conversation's explicit route, not instructions or
// selectors produced by a child. Do not accept an arbitrary command suffix.
export function compileRoute(input:Record<string,any>,bundle:string,screen:Screen,offered:Control[]):Hop[] {
  if (bundle!==safari || !screen.snapshot || input.snapshot!==screen.snapshot ||
    Object.keys(input).some(k=>!['snapshot','action','element','route','assist'].includes(k)) ||
    !offered.some(e=>e.id===input.element)) return invalid();
  return routeSpec(input);
}

export function routeSpec(input:Record<string,any>):Hop[] {
  if ((input.assist!==undefined && typeof input.assist!=='boolean') ||
      !Array.isArray(input.route) || !input.route.length || input.route.length>3) return invalid();
  const seen=new Set<string>();
  const route=Array.from(input.route,(item:any,index)=>{
    if (!item || typeof item!=='object' || Array.isArray(item) || Object.keys(item).some(k=>!['label','host','expect','alternatives'].includes(k))) return invalid();
    const {label,host,expect,alternatives}=item;
    if (!literal(expect) || expect.length>160 || !publicHost(host)) return invalid();
    if (alternatives!==undefined && (!index || !input.assist || !Array.isArray(alternatives) || !alternatives.length || alternatives.length>3)) return invalid();
    for (const name of [label,...(alternatives??[])]) {
      if (!literal(name) || name.length>100 || seen.has(name) || hazardous({id:'',name}) || secure({id:'',name}) || restricted(name)) return invalid();
      seen.add(name);
    }
    return {label,host,expect,alternatives:alternatives?.slice()};
  });
  return route;
}

export function target(p:Page,label:string) {
  const [one,other]=links(p,label);
  if (!one || other || !safeLink(p,one)) return;
  for (const node of p.path(one)) {
    if (node===p.web) break;
    if (restricted(caption(node)) || (typeof node.value==='string' && restricted(node.value))) return;
  }
  return one;
}

// Bind the actual chosen link, including an approved alias. A late title
// with independent page evidence gets one observation in the same preflight,
// not a second operation, approval or click.
export function routeTarget(from:Page,link:Control,previous?:Hop,verifiedResult=false):Probe {
  let pendingTitle:string|undefined;
  return screen=>{
    const p=page(screen);
    if (!p || p.key!==from.key || (previous && !hasMarker(p,previous))) return conflict('page_changed');
    if (!sameFocus(from.focus,p.focus)) return conflict('focus_changed');
    const current=target(p,caption(link));
    if (!current || !samePath(from,p,link,current)) return conflict('link_changed');
    if (pendingTitle && pendingTitle!==p.titles) return conflict('page_changed');
    if (p.titles!==from.titles && !verifiedResult) {
      if (!previous || p.focus || JSON.stringify(p.tabIds)!==JSON.stringify(from.tabIds)) return conflict('page_changed');
      if (!pendingTitle) {
        pendingTitle=p.titles;
        return {status:'pending',reason:'timeout_page_title'};
      }
    }
    return ready;
  };
}

// SHOW is a proposal, not click authority. Only an explicitly listed,
// uniquely present alias for this hop may replace an absent literal.
export function equivalent(p:Page,hop:Hop,id?:string) {
  if (!id || !hop.alternatives || links(p,hop.label).length) return;
  const visible=hop.alternatives.filter(s=>links(p,s).length);
  if (visible.length===1 && target(p,visible[0])?.id===id) return visible[0];
}

export function hasMarker(p:Page,hop:Hop) {
  return p.host===hop.host && p.body.some(e=>/^(?:AX)?(?:Link|StaticText|Heading|MenuItem|Cell)$/.test(e.role??'') &&
    (caption(e).includes(hop.expect) || (/^(?:AX)?(?:StaticText|Heading|Cell)$/.test(e.role??'') &&
      typeof e.value==='string' && normal(e.value).includes(hop.expect))) && p.path(e).every(readable));
}

// The native strip can report more tabs than the visible AX children. A
// missing/unrecognised count is never evidence that Safari opened a tab.
function tabCount(screen:Screen,strip:string|undefined) {
  const label=screen.controls.find(e=>e.id===strip)?.name??'';
  const match=/^(?:标签页栏|標籤頁列|標籤頁欄|分頁列|Tab Bar)[,，]\s*(\d{1,5})\s*(?:个标签页|個標籤頁|個分頁|tabs?)$/i.exec(label)
    ?? /^タブバー[、,，]\s*(\d{1,5})\s*個のタブ$/.exec(label);
  return match ? Number(match[1]) : undefined;
}

type TabFeedback={reason:string;before:number;after:number;added:number;missing:number;active:'source'|'existing'|'new'|'none'};

export type Verdict={status:'ready'|'pending'|'stop';reason?:string;tabs?:TabFeedback;frame?:string};
export type Probe=(screen:Screen)=>Verdict;

// Shared by native tab creation and link navigation. A tab verdict alone
// never authorizes typing: the caller must verify the exact focused field.
export function trackTabs(before:Screen,from:Pick<Page,'tab'|'tabIds'>,newTabKey=false) {
  const priorTabs=safariTabs(before), original=priorTabs.map(e=>e.id), ids=new Set(original);
  const source=from.tab.id, known=new Set([...original,...from.tabIds]);
  const count=tabCount(before,from.tab.parent);
  let candidate:string|undefined, pinned:string|undefined, opening=false;
  let partial:{snapshot:string; layout:string}|undefined;
  let staleSelection:string|undefined;
  // A full rebuild is ambiguous. For an append after the final source we
  // can account for a minority of in-place background replacements: every
  // retained ID stays in its slot and the replacement has the same native
  // role and label. The label can only veto, never identify a new target.
  const remounted=(after:Screen,current:Set<string>)=>{
    const rows=safariTabs(after);
    return original.at(-1)===source && priorTabs.every((old,i)=>{
      const now=rows[i];
      return now.id===old.id || (!current.has(old.id) && !ids.has(now.id) && !!old.name &&
        now.role===old.role && now.name===old.name);
    });
  };
  return (after:Screen,tab:Control|undefined,tabIds:string[],leaving:boolean)=>{
    const current=new Set(tabIds), reported=tabCount(after,from.tab.parent);
    const extra=tabIds.filter(id=>!ids.has(id));
    const missing=ids.size+extra.length-tabIds.length;
    // A blank selection is not the source or a new tab. Keep checking strip
    // changes and pin any candidate, but grant no selection until observed.
    const active=!tab?'none':tab.id===source?'source':known.has(tab.id)?'existing':'new';
    const info=(reason:string):TabFeedback=>({reason,before:ids.size,after:tabIds.length,added:extra.length,missing,active});
    const stop=(reason:string)=>({state:'stop',info:info(reason)} as const);
    const selection=()=>({state:'selection',opening:opening || !!candidate,info:info('await_selection')} as const);
    if (!current.has(source)) return stop('source_missing');
    if (pinned && tab && pinned!==tab.id) return stop('selection_changed');
    if (candidate && !current.has(candidate)) return stop('candidate_changed');
    // A hidden old tab resurfacing is not evidence of creation. Do not bind
    // it even when the native label and the visible list now agree.
    if (extra.length && count!==undefined && count>ids.size) return stop('incomplete_source');
    const growth=count===ids.size && reported===ids.size+1;
    const unselected=!tab || active==='source';
    const countFirst=!candidate && unselected && current.size===ids.size;
    const appended=current.size===ids.size+1 && !known.has(tabIds.at(-1)!);
    // Once vetted in their slots, the same background IDs can change titles
    // while the start page loads. Still require the independent second frame.
    const rebuilt=missing>1 && missing*2<ids.size && growth && (countFirst || appended) &&
      ((newTabKey && partial && partial.layout===JSON.stringify(tabIds)) || remounted(after,current));
    if (tab && active==='existing') {
      // During MOD+T only, quarantine a stale selection in an otherwise
      // fully accounted-for remount. Never accept that ID, even if repeated.
      if (!newTabKey || !rebuilt || pinned || (candidate && !staleSelection) ||
          (staleSelection && staleSelection!==tab.id)) return stop('existing_selected');
      staleSelection=tab.id;
    }
    if (staleSelection && (active==='source' || !growth)) return stop('selection_changed');
    if ((missing>1 && !rebuilt) || extra.length>missing+1 || (reported!==undefined && reported>Math.max(count??0,ids.size)+1))
      return stop('ambiguous');
    if (growth && pinned===source) return stop('ambiguous');
    if (growth) opening=true;
    if (opening && reported!==undefined && !growth) return stop('count_changed');
    // The native count can lead the new AX child. Do not pin the source or
    // credit its content while waiting, even if a background ID changed first.
    if (opening && !candidate && unselected &&
        (!extra.length || (tabIds.at(-1)===source && extra.length<=missing))) {
      // A remounted background control already seen before the source can
      // never become a new candidate, even if Safari later reorders it.
      for (const id of extra) known.add(id);
      return selection();
    }
    if (!extra.length && !opening) {
      if (!tab) return selection();
      if (leaving) pinned=source;
      return {state:'same'} as const; // background order is not identity
    }
    if (pinned===source || !extra.length) return stop('ambiguous');
    const next=missing ? tabIds.at(-1)! : extra[0];
    if (known.has(next)) return stop('ambiguous');
    if ((candidate && candidate!==next) || (active==='new' && tab?.id!==next)) return stop('candidate_changed');
    if (missing===1) {
      // A single background tab can also be temporarily clipped out.
      const replacement=extra.find(id=>id!==next);
      const prior=original.flatMap(id=>current.has(id)?[id]:replacement?[replacement]:[]);
      if (original.at(-1)!==source || prior.some((id,i)=>tabIds[i]!==id)) return stop('ambiguous');
    }
    for (const id of extra) if (id!==next) known.add(id);
    candidate=next;
    if (!tab || active!=='new') return selection();
    pinned=tab.id;
    if (missing || staleSelection) {
      // Wait for the full set, or independent native +1 and the same layout
      // in a distinct observation. Reusing one snapshot is not confirmation.
      const layout=JSON.stringify(tabIds);
      if (!growth || partial?.layout!==layout || partial.snapshot===after.snapshot) {
        partial=growth ? {snapshot:after.snapshot,layout} : undefined;
        return {state:'background',info:info('background_change')} as const;
      }
    }
    return {state:'new'} as const;
  };
}

// A transient is permission to observe, never to replay a sent click. Check
// origins even when the address bar updates ahead of the native selection.
export function trackArrival(before:Screen,from:Page,hop:Hop,source:Screen=before):Probe {
  const checkTabs=trackTabs(before,from);
  const root=from.path(from.tab).at(-1)?.id;
  let leftSource=false, destination:string|undefined, document:string|undefined, tabs:TabFeedback|undefined;
  let retiring=from.web.id, transition:string|undefined;
  // Per-click, bounded by the observation budget. Consecutive handoffs may
  // expose A, A+B, B+C before the first complete page is visible.
  const shells=new Set<string>();
  const handoffs=new Set([retiring]);
  // Content observed on the source or a redirect must not become destination
  // evidence just because a detached or embedded subtree later attaches.
  const previousDocs=new Set(before.controls.filter(isWebArea).map(e=>e.id));
  if (source!==before) for (const doc of source.controls) if (isWebArea(doc)) previousDocs.add(doc.id);
  const stop=(reason:string,frame?:string)=>({status:'stop',reason,tabs,frame} as const);
  return after=>{
    const frame=inspectSafariFrame(after,retiring,shells);
    if ('issue' in frame) return stop('invalid_frame',frame.issue);
    if (frame.root.id!==root) return stop('invalid_frame','window_changed');
    if (frame.url.id!==from.url.id) return stop('invalid_frame','address_changed');
    if (frame.strip!==from.tab.parent) return stop('invalid_frame','strip_changed');
    const {tab,tabIds,url,web,host,page:p}=frame;
    const leaving=!!url.value && frame.location!==from.location;
    const check=checkTabs(after,tab,tabIds,leaving);
    if ('info' in check) tabs=check.info;
    if (check.state==='stop') return stop('tab_changed');
    // Transitions can delay acceptance, never bypass a conflicting origin,
    // tab or document. Carry the last transition into a successful receipt.
    const wait=check.state==='selection' || check.state==='background' ? check.state : frame.transition;
    const pending=(part:string,detail?:string)=>{
      const current=frame.transition ?? detail;
      transition=current ?? transition;
      return {status:'pending',reason:`timeout_${wait??part}`,tabs,frame:current} as const;
    };
    const remember=()=>{
      // The document may precede the native URL. Remember all sightings for
      // exclusion, but only advance each rooted handoff once, never backwards.
      if (web && (!frame.overlap || leaving) && !handoffs.has(web.id)) {
        retiring=web.id;
        handoffs.add(retiring);
      }
      for (const doc of frame.documents) previousDocs.add(doc.id);
    };
    if (!leaving) {
      if (leftSource || (url.value && web && web.id!==from.web.id && !frame.overlap)) return stop('source_return');
      remember();
      return pending('address');
    }
    leftSource=true;
    if (destination && destination!==frame.location) {
      // Fixed categories only. Never put addresses or their parts in a receipt.
      const here=String(frame.location);
      const change=host!==hop.host ? 'destination_origin' :
        destination.split(/[?#]/,1)[0]!==here.split(/[?#]/,1)[0] ? 'destination_path' :
        destination.split('#',1)[0]!==here.split('#',1)[0] ? 'destination_query' : 'destination_fragment';
      return stop('destination_changed',change);
    }
    const u=host==='www.baidu.com' ? new URL(String(url.value)) : undefined;
    const opening=check.state==='selection' ? check.opening : check.state!=='same';
    if ((opening && url.value==='about:blank') || (u?.pathname==='/link' && u.searchParams.get('url'))) {
      remember();
      return pending('redirect');
    }
    if (host!==hop.host) return stop('unexpected_host');
    destination=String(frame.location);
    // URL, tab and page content commit independently. A missing AX subtree
    // cannot establish or break a pin. A source or redirect is never proof.
    if (!web) return pending('document',document?'document_missing':undefined);
    if (previousDocs.has(web.id)) return document?stop('destination_changed','document_reused'):pending('document');
    if (frame.placeholder && (!document || shells.has(web.id))) {
      // A known empty shell may delay, never replace, a committed page.
      shells.add(web.id);
      return pending('document','document_shell');
    }
    if (document && document!==web.id) return stop('destination_changed','document_replaced');
    // Pin the first substantive candidate even if its marker or selection
    // is late. Once committed, never rebind to another ID at the same URL.
    document=web.id;
    shells.delete(document);
    if (wait || !p) return pending('document');
    return hasMarker(p,hop)?{status:'ready',tabs,frame:transition}:pending('marker');
  };
}

// Scope both scrolling and optional alternative selection to this verified
// document. Never offer native tab titles, field values or the route suffix.
export function sameLookup(a:Screen,b:Screen,origin:Page,label:string,alternatives?:string[]) {
  const prior=lookup(origin,label,a,alternatives), now=lookup(origin,label,b,alternatives);
  if (!prior || !now || prior.pause!==now.pause) return false;
  if (prior.hit || now.hit) return !!prior.hit && !!now.hit && samePath(prior.page,now.page,prior.hit,now.hit);
  return prior.labels.length===now.labels.length && prior.labels.every((e,i)=>controlKey(e)===controlKey(now.labels[i]));
}
export function lookup(origin:Page,label:string,screen:Screen,alternatives?:string[]) {
  const p=page(screen);
  if (!p || p.key!==origin.key || p.focus) return;
  const hit=target(p,label);
  if (!hit && links(p,label).length) return; // don't scroll past an ambiguous or unsafe match
  const aliases=alternatives?.filter(s=>links(p,s).length)??[];
  const choice=aliases.length===1 && target(p,aliases[0]);
  if (aliases.length && (!choice || !choice.name)) return; // ambiguous, unsafe or no shareable label
  const labels=p.body.filter(e=>!aliases.includes(caption(e)) && /^(?:AX)?(?:Link|MenuItem|Heading)$/.test(e.role??'') && p.path(e).every(readable));
  if (choice && choice.name) labels.splice(Math.min(labels.length,63),0,choice);
  return {page:p,labels,hit,pause:!!choice};
}
