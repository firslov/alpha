import { Reobserve, secure, shellText, type Control } from './actions.js';
import type { Screen } from './plan.js';
import { publicHost, routeSpec, target, type Probe } from './route.js';
import { chrome, conflict, inspectSafariFrame, links, normal, safari, searchField, type Page } from './safari.js';
import { compileSection } from './section.js';

const reject=():never=>{throw new Reobserve('LOOKUP requires the offered Safari address field, a public searchHost, query and a literal public route. No input sent.');};
// Validate the entire contract before opening a tab. No arbitrary URL, key,
// result rank, alternate search provider or model-generated query.
function searchSpec(input:Record<string,any>,bundle:string) {
  const {searchHost,query,assist}=input;
  if (bundle!==safari || Object.keys(input).some(k=>!['searchHost','query','route','assist'].includes(k)) ||
      !publicHost(searchHost) || typeof query!=='string' || !query || query.length>160 || normal(query)!==query ||
      /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(query) || secure({id:'',name:query}) || shellText(query)) return reject();
  return {searchHost,query,route:routeSpec(input),assist:assist===true};
}
// Copy only the approved declarative task before queuing or asking for consent.
// The caller cannot supply snapshots, controls or commands to a start request.
export function startSpec(input:any,bundle:string) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return reject();
  const {section,...request}=input;
  return {...searchSpec(request,bundle),section:compileSection(section)};
}
export function compileLookup(input:Record<string,any>,bundle:string,base:Screen,offered:Control[]) {
  const {snapshot,element,action,...request}=input;
  if (action!=='LOOKUP' || !snapshot || snapshot!==base.snapshot) return reject();
  const {searchHost:host,...task}=searchSpec(request,bundle);
  const address=chrome(base)?.field;
  if (!address || address.id!==element || !offered.includes(address)) return reject();
  return {element:address.id,host,...task};
}
export type Search=ReturnType<typeof compileLookup>;

// Check the native origin even if WebKit has not attached a document. Only
// the initial submission and an exact Baidu query may lack a URL.
export function lookupArrival(task:Search,search:boolean,priorDocuments?:ReadonlySet<string>):Probe {
  const home=`https://${task.host}`;
  return screen=>{
    const frame=chrome(screen);
    if (!frame) return {status:'stop',reason:'invalid_chrome'};
    const value=frame.field.value;
    const pending={status:'pending',reason:search?'timeout_result':'timeout_search_form'} as const;
    const blank=!value || value==='about:blank';
    const atHome=value===home || value===home+'/';
    const queryEcho=search && task.host==='www.baidu.com' && value===task.query && !/[:/\\]/.test(task.query);
    if (!blank && !atHome && !queryEcho) {
      if (!search || typeof value!=='string' || !URL.canParse(value)) return {status:'stop',reason:'unexpected_host'};
      const u=new URL(value);
      if (u.origin!==home || u.username || u.password) return {status:'stop',reason:'unexpected_host'};
    }
    const observed=inspectSafariFrame(screen,priorDocuments);
    if ('issue' in observed) {
      // The address bar we just submitted may still own focus on its first
      // echo. It cannot authorize a search edit or mask another focus owner.
      if (observed.issue==='address_focus' && !search && !screen.controls.some(e=>e!==frame.field && e.focused)) return pending;
      if (observed.issue==='focus_conflict' || observed.issue==='address_focus') return conflict('focus_conflict');
      return {status:'stop',reason:'invalid_frame',frame:observed.issue};
    }
    // A provisional frame cannot prove success, but an occupied field in
    // the new main document must not be hidden by a separate detached tree.
    if (!search && !blank && observed.web && !priorDocuments?.has(observed.web.id) && observed.occupied)
      return {status:'stop',reason:'field_occupied'};
    if (observed.gap) return {status:'pending',reason:`timeout_${observed.gap}`,frame:observed.gap};
    const p=observed.page;
    if (blank || !p) return pending;
    if (!search) {
      if (priorDocuments?.has(p.web.id)) return {status:'pending',reason:'timeout_document'};
      return landing(p,task,frame.tab.id)?{status:'ready'}:pending;
    }
    if (links(p,task.route[0].label).length>1) return {status:'stop',reason:'ambiguous_result'};
    return resultLink(p,task,frame.tab.id)?{status:'ready'}:pending;
  };
}

export function landing(p:Page,task:Search,tab:string) {
  if (p.tab.id!==tab || p.url.id!==task.element || p.host!==task.host ||
      ![`https://${task.host}`,`https://${task.host}/`].includes(String(p.url.value)) || !p.focus ||
      (p.focus.value!=null && p.focus.value!=='') || !searchField(p,p.focus.id)) return;
  return p.focus;
}

// Safari sometimes displays the search term in its native address bar. Never
// infer a host from it. Only accept the exact Baidu search transition from
// the verified home form, with an independent title, query and heading echo.
export function resultLink(p:Page,task:Search,tab:string) {
  const {host,element,query,route}=task;
  if (p.tab.id!==tab || p.url.id!==element || p.focus) return;
  const link=target(p,route[0].label);
  if (!link || !/^(AX)?Link$/.test(link.role??'')) return;
  const fields=p.body.filter(e=>/^(AX)?(TextArea|TextField|SearchField)$/.test(e.role??'') && e.value===query && !secure(e));
  if (fields.length!==1) return;
  if (p.host===host) {
    const url=new URL(String(p.url.value));
    const terms=[...url.searchParams].filter(([key])=>/^(?:wd|word|q|query|search)$/i.test(key));
    if (terms.length===1 && terms[0][1]===query && (host!=='www.baidu.com' || url.pathname==='/s')) return link;
  }
  if (host==='www.baidu.com' && p.url.value===query && !p.host && !/[:/\\]/.test(query) &&
      p.web.name===`${query}_百度搜索` && p.path(link).some(e=>/^(AX)?Heading$/.test(e.role??'') && e.name===route[0].label)) return link;
}
