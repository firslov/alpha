import { hazardous, secure, type Control } from './actions.js';
import type { Screen } from './plan.js';
import type { Verdict } from './route.js';

export const safari = 'com.apple.Safari';
export const isModal = (e:Control) => /dialog|sheet|popover|alert/i.test(e.role ?? '');
export const address = (e:Control) => /^(智能搜索栏|智能搜尋欄|智慧型搜尋欄位|スマート検索フィールド|Smart Search (Field|Bar)|Address and Search Bar)$/i.test(e.name ?? '');
export const selected = (tab:Control) => tab.value===true || tab.selected===true;
export const normal = (s:string) => s.normalize('NFC').replace(/\s+/gu,' ').trim();
const role = (e:Control) => e.role?.replace(/^AX/,'');
export const isWebArea=(e:Control)=>role(e)==='WebArea';
const unique = <T>(list:T[]) => list.length===1 ? list[0] : undefined;

// Deduplication also runs while the address bar has focus, when a Page
// cannot be proved. AX array order must not pick a nested frame as the key.
export function documentId(screen:Screen) {
  const docs=screen.controls.filter(isWebArea);
  if (docs.length<2) return docs[0]?.id;
  const byId=new Map(screen.controls.map(e=>[e.id,e]));
  return unique(docs.filter(doc=>{
    let parent=doc.parent && byId.get(doc.parent);
    for (let n=0;parent && n<64;n++) {
      if (isWebArea(parent)) return false;
      if (role(parent)==='Window') return true;
      parent=parent.parent && byId.get(parent.parent);
    }
    return false;
  }))?.id;
}

// Compare the actionable identity, not the serialization order or layout of
// an AX snapshot. Focus and the value of an edit are checked independently.
const identity=(e:Control)=>[e.id,e.role,e.parent,e.enabled!==false,e.selected===true];
export const controlKey=(e:Control,value:unknown=e.value)=>JSON.stringify([
  ...identity(e),e.name??'',value??'',[...(e.actions??[])].sort(),
]);
export function sameFocus(a?:Control,b?:Control) {
  return a && b ? controlKey(a)===controlKey(b) : a===b;
}
export function safariTabs(screen:Screen) {
  const roots=screen.controls.filter(e=>role(e)==='Window');
  if (roots.length>1) return [];
  const root=roots[0];
  // Compact Safari may place the strip directly in the native toolbar.
  const toolbar=root && unique(screen.controls.filter(e=>role(e)==='Toolbar' && e.parent===root.id));
  const strip=unique(screen.controls.filter(e=>(!root || e.parent===root.id || (toolbar && e.parent===toolbar.id)) && /^(OpaqueProviderGroup|TabGroup|TabBar)$/.test(role(e)??'') &&
    ((root && role(e)==='TabBar') || /^(?:标签页栏|標籤頁列|標籤頁欄|分頁列|タブバー|Tab Bar\b)/i.test(e.name??''))));
  return strip ? screen.controls.filter(e=>e.parent===strip.id && /^(RadioButton|Tab)$/.test(role(e)??'')) : [];
}

// Some compact native-only views omit the toolbar ancestry entirely. Once
// a document is present, a name alone cannot identify the address bar.
function addressPath(screen:Screen,field:Control,requireToolbar:boolean) {
  if (!address(field) || role(field)!=='TextField') return;
  if (!requireToolbar && !screen.controls.some(e=>role(e)==='WebArea' || role(e)==='Window')) return [field.id,field.parent];
  const byId=new Map(screen.controls.map(e=>[e.id,e]));
  if (byId.size!==screen.controls.length) return;
  const path:string[]=[];
  let node:Control|undefined=field;
  for(let n=0;node?.parent && n<64;n++) {
    const parent:Control|undefined=byId.get(node.parent);
    if (role(node)==='WebArea') return;
    path.push(node.id);
    if (role(node)==='Toolbar') return parent && role(parent)==='Window' ? [...path,parent.id] : undefined;
    node=parent;
  }
}
export function nativeAddress(screen:Screen,field:Control,requireToolbar=false) {
  return !!addressPath(screen,field,requireToolbar);
}

// Unlike a page, the native chrome must also be identifiable when the
// address field has focus and no WebArea has attached yet.
export function chrome(screen:Screen,strict=true) {
  const all=screen.controls;
  if (new Set(all.map(e=>e.id)).size!==all.length || all.some(e=>!e.id || isModal(e) || (e.focused && secure(e)))) return;
  const roots=all.filter(e=>role(e)==='Window');
  if (roots.length>1 || (strict && !roots.length)) return;
  const tabs=safariTabs(screen), tab=unique(tabs.filter(selected));
  const field=unique(all.filter(e=>nativeAddress(screen,e,strict)));
  if (!tab || !field || field.enabled===false || secure(field) || !field.actions?.includes('SET_VALUE')) return;
  const key=JSON.stringify([roots[0]?.id,tab.parent,addressPath(screen,field,strict),field.name,field.role]);
  return {tab,tabIds:tabs.map(e=>e.id),field,key};
}

const passive=(e:Control)=>e.enabled!==false && !hazardous(e) &&
  /^(ScrollArea|WebArea|Group)$/.test(role(e)??'') && !e.actions?.some(a=>a!=='RIGHT_CLICK' && a!=='SCROLL');
const invalid=<T extends string>(issue:T)=>({issue});

// A navigation probe needs the native identity and URL even during a gap.
// Partial frames never expose a Page: no label, focus or body from them can
// authorize input or prove arrival. Only fixed categories go in diagnostics.
export function inspectSafariFrame(screen:Screen,retiring?:string|ReadonlySet<string>,shells?:ReadonlySet<string>) {
  const all=screen.controls;
  const byId=new Map(all.map(e=>[e.id,e]));
  if (byId.size!==all.length || all.some(e=>!e.id)) return invalid('invalid_ids');
  if (all.some(isModal)) return invalid('modal');
  const marked=all.filter(e=>e.focused);
  if (marked.some(secure)) return invalid('sensitive_focus');
  const root=unique(all.filter(e=>role(e)==='Window'));
  if (!root) return invalid('window');
  const tabs=safariTabs(screen), strip=tabs[0]?.parent;
  // safariTabs already proves the strip belongs to this window or its toolbar.
  if (!strip) return invalid('tab_strip');
  const selection=tabs.filter(selected), tab=unique(selection);
  if (selection.length>1) return invalid('multiple_selections');
  // A second AX walk can report the focused subtree without its parents.
  // Keep the known prefix only for classification; consumers of path() must
  // still get either a complete path to this window or no path at all.
  const trace=(e:Control,chain:Control[])=>{
    chain.push(e);
    while (e!==root) {
      if (chain.length>64) return 'document_depth';
      const parent=e.parent && byId.get(e.parent);
      if (!parent) return chain.length===1?'document_parent_missing':'document_ancestor_missing';
      if (chain.includes(parent)) return 'document_cycle';
      chain.push(parent); e=parent;
    }
  };
  const path=(e:Control)=>{
    const chain:Control[]=[];
    return trace(e,chain) ? [] : chain;
  };
  const documents=all.filter(isWebArea), roots:Control[]=[], spines:Control[][]=[];
  let gap:'document_parent_missing'|'document_ancestor_missing'|undefined;
  for (const doc of documents) {
    const chain:Control[]=[];
    const issue=trace(doc,chain);
    if (issue==='document_cycle' || issue==='document_depth') return invalid(issue);
    // A nested document inherits the top-level path. Its own content and
    // focus can never establish the main document's identity.
    if (chain.slice(1).some(isWebArea)) continue;
    if (chain.some(e=>role(e)==='Toolbar')) return invalid('document_toolbar');
    if (chain.some(e=>e.id===strip)) return invalid('document_tab_strip');
    spines.push(chain);
    // Keep scanning: an unrelated gap cannot hide a later conflict.
    if (issue) gap??=issue;
    else roots.push(doc);
  }
  const bodyOf=(doc:Control)=>all.filter(e=>e!==doc && path(e).find(isWebArea)===doc);
  // A title alone isn't content. Text, an editor, a link or an additional
  // document rules out an empty shell, even before the expected marker.
  const empty=(doc:Control,body:Control[])=>
    body.every(e=>!e.name && (e.value==null || e.value==='') && passive(e)) &&
    (doc.value==null || doc.value==='') && passive(doc) &&
    !documents.some(other=>other!==doc && path(other).includes(doc));
  // A previously observed empty shell may overlap its successor. Recheck
  // that it is still empty; never choose between two unrelated documents.
  let outgoing=roots.length===2 && retiring!==undefined
    ? unique(roots.filter(e=>typeof retiring==='string' ? e.id===retiring : retiring.has(e.id))) : undefined;
  if (!outgoing && roots.length===2 && shells?.size) {
    // With two still-empty known shells neither can prove arrival. Which
    // one is named outgoing in this provisional frame does not matter.
    outgoing=roots.find(e=>shells.has(e.id) && empty(e,bodyOf(e)));
  }
  const overlap=!!outgoing;
  const web=unique(outgoing ? roots.filter(e=>e!==outgoing) : roots);
  if (roots.length && !web) return invalid('ambiguous_documents');
  const fields=all.filter(e=>address(e) && role(e)==='TextField' && path(e).some(p=>role(p)==='Toolbar' && p.parent===root.id) && !path(e).some(isWebArea));
  const url=unique(fields);
  if (!url) return invalid(fields.length?'ambiguous_address':'missing_address');
  if (url.focused) return invalid('address_focus');
  if (url.value!=null && typeof url.value!=='string') return invalid('address_value');
  const inMain=(e:Control)=>!!web && path(e).find(isWebArea)===web;
  let focus:Control|undefined=marked[0];
  let containerFocus=false;
  if (focus && (marked.length>1 || !url.value || focus===web || !inMain(focus))) {
    // Only ancestors on the same document spine may briefly carry focus
    // without an editor. A sibling, embedded frame or active control is not
    // a loading signal. An editor still needs its own explicit focus mark.
    containerFocus=spines.some(spine=>marked.every(e=>spine.includes(e) && passive(e)));
    if (!containerFocus) {
      focus=unique(marked.filter(e=>/^(TextArea|TextField|SearchField|ComboBox|Edit)$/.test(role(e)??'')));
      if (!focus || !url.value || focus.enabled===false ||
          !focus.actions?.some(a=>a==='SET_VALUE' || a==='TYPE_TEXT')) return invalid('focus_conflict');
      const chain:Control[]=[];
      const issue=trace(focus,chain), owner=chain.find(isWebArea);
      // An empty editor may precede attachment of its only document. It can
      // request another observation, never a Page or an input target.
      const attaching=gap && !web && spines.length===1 && owner===spines[0][0] &&
        (issue==='document_ancestor_missing') && !hazardous(focus) && (focus.value==null || focus.value==='');
      if (!attaching && (issue || !web || owner!==web)) return invalid('focus_conflict');
      if (marked.some(e=>e!==focus && (!chain.includes(e) || !passive(e)))) return invalid('focus_conflict');
    }
  }
  let host:string|undefined;
  if (url.value) try {
    const u=new URL(url.value);
    if (u.protocol==='https:' && !u.username && !u.password && !u.port) host=u.hostname;
  } catch { /* Safari can show a search term instead of the URL. Never infer a host. */ }
  const tabIds=tabs.map(t=>t.id);
  // Safari can omit the root slash even before a query or fragment. Preserve
  // every other byte; URL.href would also rewrite non-root paths and escapes.
  const origin=host && `https://${host}`;
  const location=origin && url.value?.startsWith(origin) && ['', '?', '#'].includes(url.value.charAt(origin.length))
    ? origin+'/'+url.value.slice(origin.length) : url.value;
  const occupied=!!focus && !containerFocus && focus.value!=null && focus.value!=='';
  const body=web ? bodyOf(web) : [];
  const placeholder=!!web && empty(web,body);
  const frame={root,strip,tab,tabIds,url,host,location,web,overlap,documents,gap,occupied,placeholder,
    transition:gap ?? (!tab?'selection_gap':overlap?'document_overlap':containerFocus?'container_focus':undefined)} as const;
  if (!tab || !web || !url.value || frame.transition) return {...frame,page:undefined};
  // A title is not a document. Bind the document, native URL and active
  // tab to their real ancestry, independent of display names and geometry.
  const key=JSON.stringify([path(web).map(identity),web.value,path(url).map(identity),path(tab).map(identity),controlKey(url,location)]);
  const titles=JSON.stringify([screen.title,root.name,web.name,tab.name]);
  return {...frame,page:{web,tab,tabIds,url,host,location,body,path,key,titles,focus}};
}
export function safariFrame(screen:Screen) {
  const frame=inspectSafariFrame(screen);
  if (!('issue' in frame) && !frame.transition && frame.tab) return frame;
}
export function page(screen:Screen) {
  return safariFrame(screen)?.page;
}
export type Page = NonNullable<ReturnType<typeof page>>;

// Keep the raw AX controls and signature intact for approval and replay
// checks. Only a verified Safari page can reduce multiple focus marks.
export function keyboardFocus(screen:Screen,bundle?:string) {
  const marked=screen.controls.filter(e=>e.focused);
  if (bundle!==safari || marked.length<2) return marked;
  const field=page(screen)?.focus;
  return field ? [field] : marked;
}
export const focusConflict=(screen:Screen)=>keyboardFocus(screen,safari).length>1;
export const focusError='Safari focus_conflict: multiple independent or unverified focus targets. No input sent. Observe again; do not split or replay the action.';

export const caption=(e:Control) => normal(e.name || (typeof e.value==='string'?e.value:''));
const navigational=(e:Control) => /^(Link|MenuItem|StaticText)$/.test(role(e)??'') && e.actions?.includes('CLICK');
export const restricted=(s:string)=>/下载|下載|登录|登錄|登入|登出|注册|註冊|订阅|訂閱|退出|同意|download|log(in|out)|sign(in|up|out)|subscribe/i.test(
  s.normalize('NFKC').replace(/[\s\p{Cf}\p{Cc}]/gu,''));
// Include disabled duplicates when checking ambiguity. Do not treat a button's
// inner text as a link, or let an ancestor change the risk of a click.
export function links(p:Page, label:string) {
  return p.body.filter(e=>(navigational(e) || /^(Link|MenuItem)$/.test(role(e)??'')) && caption(e)===label);
}
export function readable(e:Control) {
  return !secure(e) && !/textfield|textarea|edit|searchfield|combobox/i.test(e.role??'') &&
    !e.actions?.some(a=>a==='SET_VALUE' || a==='TYPE_TEXT');
}
export function safeLink(p:Page,e:Control) {
  const label=caption(e);
  if (!label || label.length>100 || /[\p{Cf}\p{Cc}]/u.test(label) || links(p,label).length!==1 || !navigational(e)) return false;
  const chain=p.path(e);
  return chain.includes(p.web) && !chain.some(c=>c.enabled===false || !readable(c) || hazardous(c) ||
    /button|checkbox|switch/i.test(c.role??'') ||
    (typeof c.value==='string' && hazardous({id:c.id,name:c.value})));
}

// Web searches may be exposed as multiline editors. Do not infer that Enter
// means search from a placeholder or from a button elsewhere on the page.
export function searchField(p:Page, id:string, afterEdit=false) {
  // Identify the form separately from focus: a single-line SET_VALUE can
  // acquire focus. Callers must still verify focus before sending Enter.
  const field=p.body.find(e=>e.id===id);
  if (!p.host || !field || !field.actions?.includes('SET_VALUE') || field.enabled===false ||
      !/^(TextArea|TextField|SearchField)$/.test(role(field)??'') || secure(field) || hazardous(field)) return false;
  const group=p.body.filter(e=>e.parent===field.parent);
  if (group.some(e=>e!==field && /^(TextArea|TextField|SearchField|ComboBox|Edit)$/.test(role(e)??''))) return false;
  const baidu=p.host==='www.baidu.com' && /^https:\/\/www\.baidu\.com\/?$/.test(String(p.url.value));
  const named=/^(搜索|搜尋|Search|Search query|搜索框)$/i.test(field.name??'') || role(field)==='SearchField';
  if (!named && (!baidu || field.name)) return false;
  const competes=(e:Control)=>e!==field && (secure(e) || (e.actions?.includes('CLICK') && hazardous(e)));
  if (p.path(field).some(e=>e.enabled===false || hazardous(e) || secure(e)) || group.some(competes)) return false;
  const buttons=group.filter(e=>role(e)==='Button' &&
    (/^(搜索|搜尋|Search)$/i.test(e.name??'') || (baidu && e.name==='百度一下')));
  if (buttons.length) return buttons.length===1 && buttons[0].enabled!==false && buttons[0].actions?.includes('CLICK')
    && controlKey(buttons[0]);
  if (!afterEdit || !baidu) return false;
  const hint=unique(p.body.filter(e=>role(e)==='StaticText' && e.value==='请按“回车”键发起检索'));
  if (!hint || !p.path(hint).every(readable)) return false;
  if (hint.parent!==field.parent) {
    const container=group.find(e=>e.id===hint.parent);
    if (!container || role(container)!=='Group' || container.actions?.includes('CLICK') ||
      p.body.some(e=>e.parent===container.id && competes(e))) return false;
  }
  return 'baidu-hint';
}

// Baidu replaces its submit button with an explicit keyboard hint. This
// transition can happen during either the edit or the Enter approval.
export function sameSubmit(before:Page,after:Page,id:string,edited=false) {
  const prior=searchField(before,id,edited);
  if (!prior) return false;
  const next=searchField(after,id,true);
  return prior===next || next==='baidu-hint';
}

// Bind the whole path below the main document. Once the editor has focus,
// CLICK may disappear; the relevant capability is still SET_VALUE. Only
// the echo check has independent evidence for a changed value.
export function samePath(a:Page,b:Page,first:Control,last:Control,mode:'control'|'field'|'echo'='control') {
  if (a.key!==b.key) return false;
  const path=(p:Page,e:Control)=>{
    const nodes=p.path(e), end=nodes.indexOf(p.web);
    if (end<1 || !p.body.includes(e)) return;
    if (mode!=='control') {
      if (!e.actions?.includes('SET_VALUE')) return;
      nodes[0]={...e,actions:['SET_VALUE'],value:mode==='echo' ? undefined : e.value};
    }
    return JSON.stringify(nodes.slice(0,end).map(n=>controlKey(n)));
  };
  const key=path(a,first);
  return !!key && key===path(b,last);
}

export const ready={status:'ready'} as const;
export const conflict=(reason:string):Verdict=>({status:'stop',reason});

// Shared preflight for explicit links, focused search edits and the exact
// submit paired with that edit. A missing focus marker is not a new focus.
export function pageTarget(before:Screen,after:Screen,args:Record<string,any>,searchEnter?:string):Verdict {
  const id=searchEnter ?? args.element;
  if (args.modifier || (args.action!=='SCROLL' && (!id || !['CLICK','SET_VALUE','PRESS_KEY'].includes(args.action)))) return conflict('preflight_changed');
  const a=page(before), b=page(after);
  if ((!a && focusConflict(before)) || (!b && focusConflict(after))) return conflict('focus_conflict');
  if (!a || !b || a.key!==b.key) return conflict('page_changed');
  if (args.action==='SCROLL') return sameFocus(a.focus,b.focus) ? ready : conflict('focus_changed');
  const first=a.body.find(e=>e.id===id), last=b.body.find(e=>e.id===id);
  if (!first || !last || !samePath(a,b,first,last,args.action==='CLICK'?'control':'field')) return conflict('target_changed');
  if (args.action==='CLICK' && navigational(first)) {
    if (!sameFocus(a.focus,b.focus)) return conflict('focus_changed');
    // An unscoped click has no preceding destination marker as evidence.
    return a.web.name===b.web.name && safeLink(a,first) && safeLink(b,last) ? ready : conflict('link_changed');
  }
  // A click or a single-line SET_VALUE may itself acquire focus. Never
  // infer that for Enter or a multiline edit, or after a competing focus.
  const acquire=!a.focus && !searchEnter && (args.action==='CLICK' || role(first)!=='TextArea');
  if ((!acquire && a.focus!==first) || (b.focus && (acquire || b.focus!==last))) return conflict('focus_changed');
  if (searchEnter) {
    if (!sameSubmit(a,b,id,true)) return conflict('submit_changed');
  } else {
    const submit=searchField(a,id);
    if (!submit || submit!==searchField(b,id)) return conflict('submit_changed');
  }
  return acquire || b.focus ? ready : {status:'pending',reason:'timeout_form_focus'};
}

export function localTarget(before:Screen,after:Screen,args:Record<string,any>) {
  return pageTarget(before,after,args).status==='ready';
}
