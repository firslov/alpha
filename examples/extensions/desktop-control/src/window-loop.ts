import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { decode, expectation, Reobserve, review, secure, type Control } from './actions.js';
import { inspectPNG, type Region } from './capture.js';
import { addressTarget, canContinue, compilePlan, shortcutTarget, trackNewTab, verifyEdit, type Screen } from './plan.js';
import { conflict, documentId, focusConflict, focusError, isModal, keyboardFocus, links, localTarget, nativeAddress, normal as normalized, page, pageTarget, ready, safari, safariTabs, searchField, selected, type Page } from './safari.js';
import { compileRoute, equivalent, hasMarker, lookup, routeTarget, sameLookup, target, trackArrival, type Hop, type Probe, type Verdict } from './route.js';
import { compileLookup, landing, lookupArrival, resultLink, type startSpec } from './lookup.js';
import { collectSection, compileSection, hasStart, type Section } from './section.js';
import { findControl, sameFind, visibleFind, type Planner } from './find.js';
import { pageControls, pageText } from './projection.js';
import { dataOf, type McpResult } from './mcp.js';
import { MissingWindowCaptureError, PostInputError, type DesktopService } from './service.js';

type Operation = {base?:Screen; settle?:'edit'|'target'; searchEnter?:string; destination?:{from:Page; hop:Hop; nextLabel?:string; section?:Section};
  preflight?:Probe; probe?:Probe; phase?:string; guard?:(current:Screen)=>boolean;
  valid?:()=>boolean; onDispatch?:()=>void};
const scoped=(same:(current:Screen)=>boolean,reason:string):Probe=>s=>same(s) ? ready : conflict(reason);
type Call = (name: Parameters<DesktopService['call']>[1], args: Record<string,unknown>, signal: AbortSignal,
  preflight?: Parameters<DesktopService['call']>[4]) => Promise<McpResult>;
type Frame = { snapshot:string; png:string; at:number; width:number; height:number; scale:number; scaleY:number; region?: Region };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Background tab titles (and their children) are not page results.
function visibleRows(state:Screen) {
  const tabs=safariTabs(state);
  if (!tabs.length) return state.controls;
  const hidden=new Set(tabs.filter(e=>!selected(e)).map(e=>e.id));
  if (!hidden.size) return state.controls;
  const children=new Map<string,string[]>();
  for (const e of state.controls) if (e.parent) {
    const list=children.get(e.parent) ?? [];
    list.push(e.id); children.set(e.parent,list);
  }
  // Set iteration visits added descendants once, also on a cyclic AX graph.
  for (const id of hidden) for (const child of children.get(id) ?? []) hidden.add(child);
  return state.controls.filter(e=>!hidden.has(e.id));
}

// Fingerprint the full AX view, never the filtered projection or volatile
// snapshot/timing fields. No frame history or raw input is written to disk.
// An editor may insert at the caret, or replace a fully selected value.
// Check a single insertion even when the same text occurs earlier in the field.
function echoes(old:unknown, value:unknown, text?:string) {
  if (!text || typeof value!=='string' || value===old) return false;
  if (value===text) return true;
  if (typeof old!=='string' || value.length!==old.length+text.length) return false;
  let prefix=0, suffix=0;
  while (prefix<old.length && old[prefix]===value[prefix]) prefix++;
  while (suffix<old.length && old.at(-1-suffix)===value.at(-1-suffix)) suffix++;
  const start=value.indexOf(text,old.length-suffix);
  return start>=0 && start<=prefix;
}

function view(data: any) {
  const controls: Control[] = (data.elements ?? []).map((e: Control) => secure(e) ? { ...e, value: undefined, actions: [] } : e);
  const title = typeof data.window === 'string' ? data.window : '';
  return { controls, title, signature: digest([title,controls]), snapshot: data.snapshot as string };
}
// Only decoration is admissible. Content and uncertain identity both require
// another observation. Never strip nodes from the actual dispatch snapshot.
export function nativeChange(before:Screen,after:Screen,action:string,id:string):'risk'|'content'|'decoration' {
  const old=before.controls, rows=after.controls, edit=action==='SET_VALUE';
  if (before.title!==after.title || rows.length<old.length || rows.length>old.length+1) return 'risk';
  const byId=new Map(rows.map(e=>[e.id,e]));
  const prior=new Set(old.map(e=>e.id));
  if (prior.size!==old.length || byId.size!==rows.length ||
      rows.some(e=>!e.id || isModal(e) || /^(AX)?WebArea$/.test(e.role??''))) return 'risk';
  const roots=rows.filter(e=>/^(AX)?Window$/.test(e.role??''));
  if (roots.length!==1 || roots[0].parent) return 'risk';
  const root=roots[0], target=byId.get(id);
  if (!target || secure(target) || target.enabled===false || !target.actions?.includes(action)) return 'risk';
  if (edit) {
    if (!/^(AX)?Text(Field|Area)$/.test(target.role??'') || !target.focused || rows.some(e=>e!==target && e.focused)) return 'risk';
  } else if (action!=='CLICK' || !/^(AX)?StaticText$/.test(target.role??'')) return 'risk';
  function branch(node:Control) {
    for(let n=0;n<64;n++) {
      const parent=byId.get(node.parent??'');
      if (!parent) return;
      if (parent===root) return node;
      node=parent;
    }
  }
  const subject=branch(target);
  if (!subject) return 'risk';
  const parents=new Set(rows.map(e=>e.parent));
  const title=after.title;
  // A document proxy icon may arrive together with a rebuilt title label.
  // Both are passive direct children and must repeat the exact window title.
  const caption=(e:Control)=>!!title && root.name===title && !parents.has(e.id) &&
    isDeepStrictEqual(e,{id:e.id,parent:root.id,role:e.role,value:title}) && /^(AX)?StaticText$/.test(e.role??'');
  let inserted=false;
  for(let i=0;i<rows.length;i++) {
    const b=rows[i], a=old[inserted?i-1:i];
    if (isDeepStrictEqual(a,b)) continue;
    if (a?.id===b.id) {
      if (edit && b.parent===root.id && !parents.has(b.id) && !b.actions?.length && !b.focused && !b.selected &&
          /^(AX)?ProgressIndicator$/.test(b.role??'') && Number.isFinite(a.value) && Number.isFinite(b.value) &&
          isDeepStrictEqual(a,{...b,value:a.value})) continue;
      return isDeepStrictEqual({...a,value:b.value,name:b.name},{...b,value:b.value,name:b.name}) ? 'content' : 'risk';
    }
    if (inserted || rows.length!==old.length+1 || prior.has(b.id) || parents.has(b.id)) return 'risk';
    inserted=true;
    if (/^(AX)?Group$/.test(b.role??'') && Object.keys(b).every(k=>['id','role','parent'].includes(k))) {
      const other=branch(b);
      if (other && other!==b && other!==subject && !other.focused && !other.selected) continue;
    }
    const label=rows[i+1];
    if (edit && a && label && /^(AX)?Image$/.test(b.role??'') &&
        isDeepStrictEqual(b,{id:b.id,role:b.role,parent:root.id,name:title}) && caption(a) && caption(label) &&
        (a.id===label.id || (!prior.has(label.id) && !byId.has(a.id)))) { i++; continue; }
    return 'risk';
  }
  return 'decoration';
}
function crop(value: any, frame: Frame): Region {
  const {x,y,width,height,zoom = 2} = value ?? {};
  if (!value || Object.keys(value).some(k => !['x','y','width','height','zoom'].includes(k)) ||
      ![x,y,width,height,zoom].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
      x+width > frame.width || y+height > frame.height || zoom < 1 || zoom > 4 || Math.max(width,height)*zoom > 1568)
    throw new Reobserve('Use a region inside the full PNG and zoom 1–4 (output at most 1568 px per edge).');
  return { x,y,width,height,zoom };
}
function mapPixels(frame: Frame, args: Record<string,any>) {
  const { x, y, width, height, zoom } = frame.region ?? { x:0, y:0, width:frame.width, height:frame.height, zoom:1 };
  const convert = (px:number,py:number) => {
    if (px < 0 || py < 0 || px >= width*zoom || py >= height*zoom) throw Error('Point is outside the captured image');
    return [x+px/zoom,y+py/zoom];
  };
  if (args.points) args.points = args.points.map(([px, py]:number[]) => convert(px,py));
  if (args.x !== undefined) [args.x,args.y] = convert(args.x,args.y);
  if (args.dx !== undefined) { args.dx /= zoom; args.dy /= zoom; }
}

/** One model-facing loop per window lease. Bridge clients use their own
 * frame references and approval contracts, not the conversation's state. */
export class WindowLoop {
  private state!: ReturnType<typeof view>;
  private offered: Control[] = [];
  private frame?: Frame;
  private lastImage?: string;
  private blocked = new Set<string>();
  private stalled = 0;
  // Lease-local, one use, and bound to the latest returned snapshot. Only
  // verified pages with a not-yet-seen next link can create this checkpoint.
  private checkpoint?: {token:string; at:number; route:Hop[]; index:number; key:string; section?:Section};
  constructor(readonly signal: AbortSignal, private goal: string, private call: Call,
    private approve: (detail: string, signal: AbortSignal, title: string) => Promise<boolean>,
    private bundle: string) {}

  present(data: any, query?: string, since?: Screen, expect?:string) {
    this.checkpoint=undefined;
    const next = view(data);
    if (this.state && next.signature !== this.state.signature) {
      this.frame = undefined;
      // Safari news, suggestions and scores change without user input. Keep
      // uncertain actions keyed to the original document for this lease.
      if (this.bundle!==safari) { this.blocked.clear(); this.stalled = 0; }
    }
    const initial=!this.state;
    this.state = next;
    const needle = query?.toLowerCase();
    let matches = needle ? next.controls.filter(e => [e.role,e.name,e.value].some(v => String(v ?? '').toLowerCase().includes(needle))) : next.controls;
    // Keep full local state for validation, but only return the live working
    // set for large windows. Explicit observe still supports full inspection.
    const active=this.bundle===safari && (initial || since) && matches.length>24 ? page(next) : undefined;
    const compact = !!since && matches.length > 24;
    if (!active && this.bundle===safari && (initial || since) && next.controls.some(e=>/^(AX)?WebArea$/.test(e.role??'')))
      matches=visibleRows(next);
    if (active) matches=pageControls(active,expect);
    else if (compact && since) {
      const old = new Map(since.controls.map(e=>[e.id,JSON.stringify(e)]));
      const important = (e:Control) => e.focused || isModal(e) || e.actions?.includes('SET_VALUE') ||
        (expect && [e.name,e.value].some(v=>typeof v==='string' && normalized(v).includes(expect)));
      const changes:Control[]=[], priority:Control[]=[];
      for (const e of matches) {
        if (important(e)) priority.push(e);
        else if (old.get(e.id)!==JSON.stringify(e)) changes.push(e);
      }
      matches=priority.concat(changes);
    }
    let room = active ? 3072 : compact ? 6144 : 88 * 1024;
    this.offered = matches.filter(e => {
      const bytes = Buffer.byteLength(JSON.stringify(e)) + 1;
      if (bytes > room) return false;
      room -= bytes; return true;
    });
    const f = this.frame, r = f?.region;
    const lastScreenshot = f && {snapshot:f.snapshot, width:r ? r.width*r.zoom : f.width, height:r ? r.height*r.zoom : f.height,
      scale:f.scale*(r?.zoom ?? 1), scaleY:f.scaleY!==f.scale ? f.scaleY*(r?.zoom ?? 1) : undefined, region:r};
    return {snapshot:next.snapshot, pid:data.pid, window_id:data.window_id, application:data.application, window:data.window,
      hint:data.hint, lastScreenshot, projection:active?'main+fields':compact?'changes+fields':undefined,
      omitted:(active||compact?next.controls:matches).length-this.offered.length || undefined, elements:this.offered};
  }

  async observe(query: string | undefined, signal: AbortSignal, textOnly=false) {
    if (textOnly && this.bundle!==safari) throw new Reobserve('textOnly requires Safari.');
    const data=dataOf(await this.call('observe',{},signal));
    if (!textOnly) return this.present(data,query);
    const result=this.present(data,query);
    this.offered=[];
    const current=page(this.state);
    return {...result,projection:'text',elements:[],omitted:undefined,...(current ? pageText(current,query) :
      {lines:[],reason:'Unverified Safari page. Observe controls instead.'})};
  }

  async find(snapshot:string, query:string, open:(()=>Planner)|undefined, signal:AbortSignal) {
    const started=performance.now(), base=this.state;
    if (!base.snapshot || snapshot!==base.snapshot) throw new Reobserve('Observe before finding a control.');
    const observe=async()=>dataOf(await this.call('observe',{},signal));
    const scope=this.bundle===safari ? (s:Screen)=>visibleFind(s,query,visibleRows) : undefined;
    const same=(a:Screen,b:Screen,id?:string)=>a.signature===b.signature || (this.bundle===safari && sameFind(a,b,query,id,visibleRows));
    const check=async()=>same(this.state,view(await observe()));
    const initial=await observe();
    if (!same(base,view(initial))) return {
      status:'stopped',reason:'Window changed before planning',requests:0,scrollAttempts:0,
      fresh:this.present(initial,undefined,base,query),elapsed_ms:Math.round(performance.now()-started),
    };
    const result=await findControl(query,()=>this.state,async (direction,valid)=>{
      const before=this.state;
      const step={action:'SCROLL',direction};
      const preflight=scoped(current=>same(before,current),'lookup_changed');
      const r=await this.operate({...step,snapshot:before.snapshot},false,signal,{base,valid,preflight});
      return r.status==='done' && !r.feedback.check && canContinue(step,step,before,this.state,this.bundle);
    },open,signal,check,scope);
    // No intermediate projection is an authorization to click. Check the
    // selection against a current observation before offering this one ID.
    const prior=this.state;
    const data=result.requests || result.scrollAttempts ? await observe() : initial;
    const fresh=this.present(data,undefined,base,query);
    if (result.id) {
      const hits=this.state.controls.filter(e=>e.id===result.id);
      if (!same(prior,this.state,result.id) || hits.length!==1 || Buffer.byteLength(JSON.stringify(hits))>6144) {
        result.status='stopped'; result.reason='Selection changed or too large; inspect current state.'; delete result.id;
      } else {
        this.offered=fresh.elements=hits;
        fresh.projection='selection'; fresh.omitted=this.state.controls.length-1 || undefined;
      }
    }
    return {...result,elapsed_ms:Math.round(performance.now()-started),fresh};
  }

  private async capture(snapshot: string, signal: AbortSignal) {
    let at=performance.now();
    const result = await this.call('screenshot',{snapshot},signal,{onDispatch:()=>{ at=performance.now(); }});
    const png = result.content.find(c => c.type === 'image' && c.mimeType === 'image/png')?.data;
    if (!png) throw Error('Driver returned no screenshot');
    const { width,height,scale,scaleY=scale } = dataOf(result).screenshot;
    const hash = createHash('sha256').update(png,'base64').update(`${width}/${height}/${scale}/${scaleY}`).digest('hex');
    if (performance.now()-at > 30_000) throw new MissingWindowCaptureError();
    return { snapshot, png, width, height, scale, scaleY, hash, at };
  }

  async screenshot(snapshot: string, region: unknown, ifChanged: boolean, signal: AbortSignal, waitMs=0) {
    if (!Number.isSafeInteger(waitMs) || waitMs<0 || waitMs>1000 || (waitMs && !ifChanged))
      throw new Reobserve('Use waitMs (0–1000) only with ifChanged.');
    if (region !== undefined) {
      const frame = this.frame;
      if (!frame || frame.snapshot !== snapshot || frame.region || performance.now()-frame.at > 30_000) throw new MissingWindowCaptureError();
      if (ifChanged) throw new Reobserve('Inspect a region or compare full frames, not both.');
      const selected = crop(region,frame);
      const image = await inspectPNG(frame.png,selected,signal);
      signal.throwIfAborted();
      if (this.frame !== frame || performance.now()-frame.at > 30_000) throw new MissingWindowCaptureError();
      frame.region = selected;
      return image;
    }
    // A legacy one-shot capture may reference any live snapshot of this lease.
    // A watch, in contrast, must start at the latest observation.
    if (waitMs && snapshot!==this.state.snapshot) throw new Reobserve('Use the latest observation to watch this window.');
    this.frame = undefined;
    // The single reusable image belongs to this lease. Never grant input on
    // a discarded sample. Capture time counts against the next poll deadline.
    const start=performance.now();
    for (let sample=1;;sample++) {
      const frame=await this.capture(snapshot,signal);
      signal.throwIfAborted();
      if (!ifChanged || frame.hash!==this.lastImage) {
        this.lastImage=frame.hash;
        this.frame=frame;
        return frame.png;
      }
      const remaining=waitMs-(performance.now()-start);
      if (remaining<=0 || sample>=4) return {image:'unchanged',width:frame.width,height:frame.height,inputEnabled:false,samples:sample};
      await delay(Math.min(remaining,Math.max(250,waitMs/3)),undefined,{signal});
    }
  }

  // This runs only on the first observation of the selected lease. Nothing
  // addressable survives the one-shot call, even on a stopped route.
  async runSearch(request:ReturnType<typeof startSpec>,open:(()=>Planner)|undefined,signal:AbortSignal) {
    const field=this.offered.find(e=>nativeAddress(this.state,e,true));
    const {section,...search}=request;
    const result=await this.lookup({...search,action:'LOOKUP',element:field?.id,snapshot:this.state.snapshot},open,signal,section);
    const {fresh:_,...receipt}=result;
    if ('resume' in receipt && receipt.resume) {
      receipt.resume=undefined;
      receipt.reason='Next link not visible. Stopped without the remaining clicks. Never replay.';
    }
    const destination=!section && result.status==='dispatched' && page(this.state);
    return {...receipt,document:destination ? {host:destination.host,...pageText(destination)} : undefined};
  }

  async navigate(input:Record<string,any>,open:(()=>Planner)|undefined,signal:AbortSignal) {
    const {section:raw,...args}=input;
    const section=compileSection(raw);
    if (args.action==='LOOKUP') return this.lookup(args,open,signal,section);
    if (args.resume!==undefined && section) throw new Reobserve('Cannot replace a saved section. No input sent.');
    return this.follow(args,open,signal,section);
  }

  private async lookup(input:Record<string,any>,open:(()=>Planner)|undefined,signal:AbortSignal,section?:Section) {
    const base=this.state, started=performance.now();
    const task=compileLookup(input,this.bundle,base,this.offered);
    const {element,host,query,route,assist}=task;
    const tab=trackNewTab(base,element);
    const stages:object[]=[];
    const elapsed=()=>Math.round(performance.now()-started);
    const result=(s:Screen)=>{
      const p=page(s);
      return p && tab.id && tab.pinned(s) ? resultLink(p,task,tab.id) : undefined;
    };
    const stopped=(reason:string,fresh:unknown)=>({status:'stopped',reason,stages,verified:0,remaining:route.length,elapsed_ms:elapsed(),fresh});
    try {
      const launch=await this.plan({snapshot:base.snapshot,action:'PLAN',steps:[
        {action:'HOTKEY',hotkey:'MOD+T'},{action:'SET_VALUE',element,value:`https://${host}/`},
        {action:'PRESS_KEY',key:'ENTER'},
      ]},signal,tab,lookupArrival(task,false,tab.priorDocuments));
      const {fresh:opened,...launchReceipt}=launch;
      stages.push(launchReceipt);
      const home=launch.status==='dispatched' && page(this.state);
      const field=home && tab.id && landing(home,task,tab.id);
      if (!home || !field || !this.offered.includes(field)) return stopped('Search page or focused form not verified',opened);
      const search=await this.plan({snapshot:this.state.snapshot,action:'PLAN',steps:[
        {action:'SET_VALUE',element:field.id,value:query},{action:'PRESS_KEY',key:'ENTER',expect:route[0].label},
      ]},signal,tab,lookupArrival(task,true,new Set([home.web.id])));
      const {fresh:results,...searchReceipt}=search;
      stages.push(searchReceipt);
      if (search.status!=='dispatched') {
        const last=search.receipts.at(-1);
        if (last?.feedback.input==='not_sent') return stopped(last.action==='SET_VALUE' ? 'Search edit not sent' : 'Search submission not sent',results);
        return stopped('Search action not verified',results);
      }
      const first=result(this.state);
      if (!first || !this.offered.includes(first)) return stopped('No unique verified search result',results);
      const navigation=await this.follow({action:'NAVIGATE',snapshot:this.state.snapshot,element:first.id,route,assist},open,signal,section,
        s=>result(s)?.id===first.id);
      return {...navigation,stages,elapsed_ms:elapsed()};
    } catch (error) {
      throw Error(`LOOKUP stopped. Never replay. Prior stages: ${JSON.stringify(stages)}. ${error instanceof Error?error.message:'Unknown outcome'}`);
    }
  }

  private async follow(input:Record<string,any>,open:(()=>Planner)|undefined,signal:AbortSignal,section?:Section,firstGuard?:(s:Screen)=>boolean) {
    const base=this.state, started=performance.now();
    const saved=this.checkpoint;
    let route:Hop[], offset=0;
    if (input.resume!==undefined) {
      if (!saved || input.resume!==saved.token || input.snapshot!==base.snapshot || !base.snapshot ||
          Object.keys(input).some(k=>!['action','snapshot','resume'].includes(k)) || performance.now()-saved.at>30_000)
        throw new Reobserve('Invalid or expired NAVIGATE continuation. No input sent. Inspect before proceeding.');
      route=saved.route; offset=saved.index; section=saved.section;
      open=undefined; // no fresh model budget on a continuation
    } else route=compileRoute(input,this.bundle,base,this.offered);
    this.checkpoint=undefined;
    const receipts:object[]=[];
    let fresh, reason, assistance, resume:string|undefined, verified=offset;
    const budget:{requests:number;scrollAttempts:number;direction?:'UP'|'DOWN'}={requests:0,scrollAttempts:0};
    let planner:Planner|undefined, dispatching=false, attempted=0;
    try {
      if (offset) {
        const current=dataOf(await this.call('observe',{},signal));
        fresh=this.present(current,undefined,base,route[offset].label);
      }
      for (let index=offset;index<route.length;index++) {
        signal.throwIfAborted();
        const hop=route[index], previous=route[index-1];
        let chosen=hop.label;
        let guard=index===0 ? firstGuard : undefined;
        let from=page(this.state);
        if (!from || (previous && !hasMarker(from,previous)) || (offset && index===offset &&
            (saved?.key!==from.key || from.focus || performance.now()-saved.at>30_000))) {
          reason='Unverified Safari page'; break;
        }
        // One budget across the route. The model can locate, never bind a
        // click: only a fresh, unique literal hit on this same page qualifies.
        if (index && open && budget.requests<3 && budget.scrollAttempts<3 && !links(from,hop.label).length && !from.focus) {
          const origin=from;
          const scope=(state:Screen)=>lookup(origin,hop.label,state,hop.alternatives);
          const verifiedPage=(current:Screen)=>{const p=page(current);return !!p && hasMarker(p,previous);};
          const same=(current:Screen)=>verifiedPage(current) && sameLookup(this.state,current,origin,hop.label,hop.alternatives);
          assistance=await findControl(hop.label,()=>this.state,async (direction,valid)=>{
            const before=this.state;
            const step={action:'SCROLL',direction};
            budget.direction??=direction;
            const r=await this.operate({...step,snapshot:before.snapshot},false,signal,{base,valid,preflight:scoped(same,'lookup_changed')});
            return r.status==='done' && !r.feedback.check && verifiedPage(this.state) && !!scope(this.state);
          },()=>planner??=open!(),signal,async()=>{
            const data=dataOf(await this.call('observe',{},signal));
            const current=view(data);
            // If the exact link arrives during planning, keep that frame and
            // cancel the obsolete request. Never promote a suggestion here.
            if (verifiedPage(current) && scope(current)?.hit) {
              this.present(data,undefined,base,hop.label);
              return false;
            }
            return same(current);
          },scope,budget,hop.alternatives);
          budget.requests+=assistance.requests;
          budget.scrollAttempts+=assistance.scrollAttempts;
          const prior=this.state;
          fresh=this.present(dataOf(await this.call('observe',{},signal)),undefined,base,hop.label);
          from=page(this.state);
          if (assistance.status==='candidate') {
            const id=assistance.id, before=page(prior);
            const alias=before && equivalent(before,hop,id);
            if (!alias) { reason='Unapproved or ambiguous suggestion'; break; }
            chosen=alias;
            guard=s=>{const p=page(s);return !!p && equivalent(p,hop,id)===alias;};
          }
          if (assistance.status==='stopped' || !from || !hasMarker(from,previous) ||
              !sameLookup(prior,this.state,origin,chosen) || (guard && !guard(this.state))) {
            reason='No verified match after Quick Find'; break;
          }
        }
        const link=target(from,chosen);
        if (!link || (!index && link.id!==input.element)) {
          if (index>offset && !from.focus && !links(from,hop.label).length && hasMarker(from,previous)) {
            resume=randomUUID();
            this.checkpoint={token:resume,at:performance.now(),route,index,key:from.key,section};
            reason='Next link not visible. Resume once with this snapshot; never replay.';
          } else reason='Missing, ambiguous or unsafe link';
          break;
        }
        // Never add a discovered control to the caller's offered projection.
        const canFind=open && budget.requests<3 && budget.scrollAttempts<3;
        const result=await this.operate({snapshot:this.state.snapshot,action:'CLICK',element:link.id,expect:hop.expect},
          false,signal,{base,guard,preflight:routeTarget(from,link,previous,index===0 && !!firstGuard),
            destination:{from,hop,nextLabel:canFind ? undefined : route[index+1]?.label,
              section:index===route.length-1 ? section : undefined},
            valid:offset && index===offset ? ()=>performance.now()-saved!.at<=30_000 : undefined,
            onDispatch:()=>{dispatching=true;}});
        dispatching=false;
        const {status,feedback,timing}=result;
        if (feedback.input!=='not_sent') attempted++;
        fresh=result.fresh;
        receipts.push({action:'CLICK',status,feedback,timing,rechecked:result.rechecked,alternative:chosen!==hop.label?chosen:undefined});
        if (status!=='done' || feedback.check) { reason='Destination not verified'; break; }
        verified++;
      }
    } catch (error) {
      const outcome=!dispatching ? 'click not_sent' : error instanceof PostInputError ? 'click sent, outcome unverified' : 'outcome unknown';
      throw Error(`NAVIGATE stopped at step ${offset+receipts.length+1}; ${outcome}. Never replay. Prior receipts: ${JSON.stringify(receipts)}. ${error instanceof Error ? error.message : ''}`);
    }
    let reading;
    if (!reason && section) {
      try {
        const start=page(this.state)!;
        reading=await collectSection(start,section,async (guard,probe)=>{
          const r=await this.operate({snapshot:this.state.snapshot,action:'SCROLL',direction:'DOWN'},false,signal,{base,preflight:scoped(guard,'table_changed'),probe,phase:'table',settle:'target'});
          receipts.push({action:'SCROLL',status:r.status,feedback:r.feedback,timing:r.timing});
          return r.status==='done' && !r.feedback.check ? this.state : undefined;
        },async guard=>{
          this.present(dataOf(await this.call('observe',{},signal)));
          return guard(this.state);
        });
        if (reading.status!=='bounded') reason=reading.reason;
        // No intermediate control (including the final post-scroll projection)
        // was offered to the main conversation by this text-only return.
        this.offered=[];
        fresh={snapshot:this.state.snapshot,projection:'text',elements:[]};
      } catch (error) {
        throw Error(`Section read interrupted after ${verified} verified hops. Never replay. Prior receipts: ${JSON.stringify(receipts)}. ${error instanceof Error ? error.message : ''}`);
      }
    }
    return {status:reason?'stopped':'dispatched',reason,receipts,verified,resume,section:reading,
      assistance:assistance && {...assistance,...budget,id:undefined},remaining:route.length-offset-attempted,
      elapsed_ms:Math.round(performance.now()-started),fresh};
  }

  async plan(input: Record<string,any>, signal: AbortSignal, session?:ReturnType<typeof trackNewTab>, arrival?:Probe) {
    if (input.snapshot!==this.state.snapshot || Object.keys(input).some(k=>!['snapshot','action','steps'].includes(k)))
      throw new Reobserve('Use PLAN with the latest snapshot and steps only. No input sent.');
    const base=this.state;
    const approved=this.offered;
    const steps=compilePlan(input.steps,this.bundle,base,approved);
    const tab=session ?? (steps[0].hotkey==='MOD+T' ? trackNewTab(base,steps[1].element!,false) : undefined);
    const started=performance.now();
    const receipts=[];
    let fresh, reason;
    for (const [index,step] of steps.entries()) {
      const before=this.state;
      const next=steps[index+1];
      signal.throwIfAborted();
      try {
        const prior=steps[index-1];
        const form=step.key==='ENTER' && step.expect && this.bundle===safari ? page(before) : undefined;
        const searchEnter=form && prior?.element && form.focus?.id===prior.element && searchField(form,prior.element,true)
          ? prior.element : undefined;
        const opening=step.hotkey==='MOD+T';
        const edit=this.bundle===safari && step.action==='SET_VALUE' && next?.key==='ENTER';
        const address=index && steps[0].hotkey ? addressTarget(before,steps[1].element!,tab?.remember) : undefined;
        const preflight=step.hotkey ? shortcutTarget(before,steps[1].element!,tab?.remember) : address;
        if (tab && prior?.element && arrival && !searchEnter) tab.remember(before);
        const guard=tab && !opening ? tab.pinned : undefined;
        const check:Probe|undefined=opening ? tab!.opening : edit ? s=>verifyEdit(before,s,step,next,address) :
          step.key==='ENTER' ? arrival : undefined;
        const probe:Probe|undefined=check && (s=>guard && !guard(s) ? {status:'stop',reason:'tab_or_chrome_changed'} : check(s));
        const phase=opening?'new_tab':step.action==='SET_VALUE'?(prior?.hotkey?'address_edit':'form_edit'):
          step.key==='ENTER'?(searchEnter?'search_result':address?'search_home':'submit'):step.action.toLowerCase();
        const settle=next && step.action==='SET_VALUE' ? 'edit' : session && probe ? 'target' : undefined;
        const result=await this.operate({...step,snapshot:before.snapshot},false,signal,
          {base,settle,searchEnter,guard,probe,preflight,phase});
        fresh=result.fresh;
        const {status,feedback,timing}=result;
        receipts.push({action:step.action,status,feedback,timing});
        if (status!=='done' || feedback.check || result.settled?.timed_out || result.settled?.cancelled) {
          reason='Unverified result'; break;
        }
        if (next && !probe && !canContinue(step,next,before,this.state,this.bundle)) {
          reason=this.bundle===safari && focusConflict(this.state) ? 'focus_conflict' : 'Unexpected focus, form or window change';
          break;
        }
        // An intermediate projection is never sent to the model. Rebind only
        // an originally offered, still identical field, not the whole view.
        if (next?.element && !this.offered.some(e=>e.id===next.element)) {
          const target=this.state.controls.find(e=>e.id===next.element);
          if (!target || !approved.some(e=>e.id===next.element)) { reason='Field unavailable'; break; }
          this.offered=[target];
        }
      } catch(error) {
        const prefix=`PLAN stopped at step ${index+1}; ${receipts.length} previous dispatches. Never replay; inspect first. Prior receipts: ${JSON.stringify(receipts)}. `;
        throw new Error(prefix+(error instanceof Error?error.message:'Input outcome unknown.'));
      }
    }
    return {status:reason?'stopped':'dispatched',reason,receipts,remaining:steps.length-receipts.length,
      elapsed_ms:Math.round(performance.now()-started),fresh};
  }

  // Evaluate each returned frame once. A transition can request bounded
  // observations, never another input. A conflict ends this action immediately.
  private async waitForPage(initial:any, waiting:(state:Screen)=>boolean, signal:AbortSignal) {
    let current=initial;
    const end=performance.now()+1500;
    for (const ms of [70,130,230,350,500,0]) {
      if (current.settled?.cancelled || current.settled?.timed_out) break;
      const state=view(current);
      if (!waiting(state) || state.controls.some(isModal) || !ms || performance.now()+ms>end) break;
      await delay(ms,undefined,{signal});
      signal.throwIfAborted();
      current=dataOf(await this.call('observe',{},signal));
    }
    return current;
  }

  async operate(input: Record<string,any>, pointer: boolean, signal: AbortSignal, options:Operation={}) {
    const {base:planBase,searchEnter,destination}=options;
    const started=performance.now();
    const {name,args} = decode(input,pointer);
    const before = this.state;
    const frame = this.frame;
    const checkFrame = () => {
      if (pointer && (!frame || frame.snapshot !== args.snapshot || performance.now()-frame.at > 30_000)) throw new MissingWindowCaptureError();
    };
    checkFrame();
    if (pointer && frame) mapPixels(frame,args);
    if (!pointer && args.snapshot !== before.snapshot) throw new Reobserve('Old snapshot. No input sent; use the latest observation.');
    const expect = expectation(input.expect);
    const wait = args.action === 'WAIT';
    const repeatable = wait || args.action === 'SCROLL' || name === 'scroll_at';
    if (!before.snapshot) throw new Reobserve('Missing post-action view. Observe before continuing.');
    const chord: string | undefined = args.hotkey ?? args.key ?? args.keys;
    const text: string | undefined = args.value ?? args.text;
    const signatureFor=(state:Screen)=>{
      const document=this.bundle===safari ? documentId(state) : undefined;
      return chord ? digest([document,'key',chord.split('+').sort()]) :
        text !== undefined ? digest([document,'text',args.element ?? keyboardFocus(state,this.bundle)[0]?.id,text.normalize('NFC')]) :
        digest([document,name, {...args,snapshot:undefined}, pointer ? this.lastImage : undefined]);
    };
    let signature=signatureFor(before);
    if (!repeatable && this.blocked.has(signature)) {
      if (++this.stalled >= 2) throw Error('Repeated unverified input stopped. Do not restart automatically.');
      throw new Reobserve('Duplicate unverified action blocked. No input sent. Check the result or ask the user; do not retry.');
    }
    const allowed=destination ? destination.from.body.filter(e=>e.id===args.element) : this.offered;
    const focus=keyboardFocus(before,this.bundle);
    // A rejected PLAN must not become writable by splitting it into single
    // steps, even when the next AX snapshot is byte-for-byte identical.
    if (this.bundle===safari && focus.length>1 && (text!==undefined || chord)) throw new Reobserve(focusError);
    const detail = review(name,args,before.controls,allowed,`${this.goal} ${before.title}`,focus);
    if (destination && detail) throw new Reobserve('Unsafe navigation. Stop and inspect; never replay the route.');
    if (detail && !await this.approve(detail,signal,before.title)) throw Error('Desktop action not approved. Stopped without sending this input.');
    signal.throwIfAborted();
    // Approval may take time. Never re-target a changed control, dialog or
    // focused field. Raw typing cannot rely on an old keyboard focus either.
    if (pointer && !repeatable && name!=='type_text') {
      const current = dataOf(await this.call('observe',{},signal));
      if (view(current).signature !== before.signature) {
        this.frame = undefined;
        return {status:'changed',feedback:{input:'not_sent', reason:'Window changed before dispatch; review the new view.'}, fresh:this.present(current)};
      }
    }
    checkFrame();
    this.frame = undefined;
    let recoveredFrame=false;
    if (detail && pointer) {
      // A canvas can change without AX events. Compare the whole authorized
      // PNG (also for a zoomed crop), locally, without granting a new frame.
      let verified = await this.capture(args.snapshot,signal);
      // A blinking caret can produce two alternating frames. Only wait for
      // an exact return, never accept a masked or merely similar image.
      if (frame && verified.hash!==this.lastImage && name==='click_at' && focus.length===1 &&
          focus[0].actions?.includes('TYPE_TEXT') && !secure(focus[0]) &&
          before.controls.some(e=>e.role==='WebArea') && !before.controls.some(isModal) &&
          frame.width===verified.width && frame.height===verified.height &&
          frame.scale===verified.scale && frame.scaleY===verified.scaleY) {
        const x=Math.max(0,Math.floor(args.x)-64), y=Math.max(0,Math.floor(args.y)-64);
        const region={x,y,width:Math.min(frame.width-x,129),height:Math.min(frame.height-y,129),zoom:1};
        const [oldTarget,newTarget]=await Promise.all([frame.png,verified.png].map(p=>inspectPNG(p,region,signal)));
        const alternate=verified.hash;
        for (let i=0; oldTarget===newTarget && i<3 && verified.hash===alternate; i++) {
          await delay(170,undefined,{signal});
          checkFrame();
          const state=view(dataOf(await this.call('observe',{},signal)));
          if (state.signature!==before.signature) break;
          verified=await this.capture(args.snapshot,signal);
          recoveredFrame=verified.hash===this.lastImage;
        }
      }
      if (verified.hash !== this.lastImage) throw new Reobserve('Image changed during approval. No input sent; prefer an offered control or take a fresh screenshot.');
      checkFrame();
    }
    const admitted=performance.now();
    let checked=admitted;
    let dispatchedFrom=before;
    let reobserved=false, preflightReason:string|undefined;
    const verify = !pointer && (!repeatable || planBase) ? (fresh:any):boolean|'pending' => {
      const current=view(fresh);
      checked=performance.now();
      // One admission path. Never fall back to a weaker policy after the
      // scoped proof fails, and never treat a transition as authorization.
      const changed=current.signature!==before.signature;
      const target:Verdict=!changed && !reobserved ? ready :
        this.bundle===safari && (text!==undefined || chord) && focusConflict(current) ? conflict('focus_conflict') :
        options.preflight ? options.preflight(current) :
        this.bundle===safari && (!detail || searchEnter) ? pageTarget(before,current,args,searchEnter) :
        this.bundle!==safari && !detail && !planBase &&
          nativeChange(before,current,args.action,args.element)==='decoration'
          ? ready : conflict('preflight_changed');
      preflightReason=target.reason;
      if (target.status==='stop') return false;
      if (options.guard && !options.guard(current)) { preflightReason='context_changed'; return false; }
      if (options.valid && !options.valid()) { preflightReason='expired'; return false; }
      if (target.status==='pending') { reobserved=true; return 'pending'; }
      if (changed && !repeatable) {
        // Deduplicate on the actual dispatch frame, including newly attached documents.
        signature=signatureFor(current);
        if (this.blocked.has(signature)) { preflightReason='duplicate_input'; return false; }
      }
      dispatchedFrom=current;
      checked=performance.now();
      return true;
    } : undefined;
    const linkExpect=expect && !destination && !detail && this.bundle===safari && args.action==='CLICK' &&
      localTarget(before,before,args);
    // A verified LOOKUP or table has its own postcondition. Do not wait for
    // window-wide silence on a busy page. Keep edit debounce and raw PLAN.
    const settle=options.settle ?? (destination || searchEnter || linkExpect ? 'target' : undefined);
    // Raw typing must recheck focus inside the same service lock as dispatch,
    // after any approval and image checks. Never infer focus from a click.
    const verifyFocus = name==='type_text' || recoveredFrame ? (fresh:any)=>{
      checked=performance.now();
      return view(fresh).signature===before.signature;
    } : undefined;
    const admission = pointer && frame ? {deadline:frame.at+30_000,verify:verifyFocus} : verify ? {verify,settle,onDispatch:options.onDispatch} : undefined;
    const result = dataOf(await this.call(name,args,signal,admission));
    const returned=performance.now();
    const sent = result.status === 'done';
    const refused = result.status === 'changed' || result.status === 'stale';
    let fresh = result.fresh;
    let delayed = false;
    // Search results must appear in the main document, not Safari chrome or an iframe.
    const visible=(state:Screen,needle:string)=>(searchEnter ? page(state)?.body ?? [] :
      this.bundle===safari ? visibleRows(state) : state.controls)
      .some(e=>[e.name,e.value].some(v=>typeof v==='string' && normalized(v).includes(needle)));
    const probe=options.probe ?? (destination && trackArrival(dispatchedFrom,destination.from,destination.hop,before));
    let arrival:Verdict|undefined;
    // For an explicit editor click only, allow one read-only settle. A raw
    // coordinate has no field identity and cannot prove the intended focus.
    const editor = this.bundle!==safari && args.action==='CLICK' && !probe && !args.modifier
      ? dispatchedFrom.controls.find(e=>e.id===args.element && /^(AX)?(TextArea|TextField|SearchField|ComboBox)$/.test(e.role??'') &&
          !secure(e) && e.actions?.some(a=>a==='TYPE_TEXT' || a==='SET_VALUE')) : undefined;
    const focusState=(state:Screen)=>{
      const fields=keyboardFocus(state,this.bundle);
      if (!editor || state.title!==dispatchedFrom.title || state.controls.some(isModal)) return 'conflict';
      const matches=state.controls.filter(e=>e.id===editor.id);
      const e=matches[0];
      if (matches.length!==1 || e.role!==editor.role || e.parent!==editor.parent || e.name!==editor.name ||
          e.enabled===false || secure(e) || !e.actions?.some(a=>a==='TYPE_TEXT'||a==='SET_VALUE')) return 'conflict';
      return !fields.length ? 'pending' : fields.length===1 && fields[0]===e ? 'verified' : 'conflict';
    };
    const waiting=(state:Screen)=>{
      if (editor && focusState(state)!=='verified') return focusState(state)==='pending';
      if (!probe) return !!expect && !visible(state,expect);
      arrival=probe(state);
      if (arrival.status!=='ready') return arrival.status==='pending';
      // Explicit PLAN text expectations are additional constraints, not
      // interchangeable with proof of a tab or a field value.
      if (expect && !destination && args.action!=='PRESS_KEY' &&
          (!visible(state,expect) || visible(dispatchedFrom,expect))) {
        arrival={status:'stop',reason:'text_unverified'};
        return false;
      }
      if (destination?.section) return !hasStart(page(state)!,destination.section);
      return !!destination?.nextLabel && !links(page(state)!,destination.nextLabel).length;
    };
    if (sent && (expect || probe || editor) && fresh && !result.settled?.cancelled && !result.settled?.timed_out) {
      try {
        if (this.bundle===safari && !pointer) {
          const first=fresh;
          fresh=await this.waitForPage(first,waiting,signal);
          delayed=fresh!==first;
        } else if (waiting(view(fresh))) {
          fresh = dataOf(await this.call('settle',{snapshot:fresh.snapshot},signal));
          delayed = true;
        }
      } catch (error) {
        if (wait) throw error;
        throw new PostInputError(args.action ?? name,error);
      }
    }
    const display = fresh && this.present(fresh,undefined,planBase ?? before,expect);
    const timing={ review_ms:Math.round(admitted-started), preflight_ms:Math.round(checked-admitted),
      dispatch_ms:Math.round(returned-checked), settle_ms:result.settled?.elapsed_ms,
      feedback_ms:Math.round(performance.now()-returned) };
    if (!fresh) { this.state.snapshot = ''; this.offered = []; }
    const uncertain = !fresh || !sent || result.settled?.cancelled || fresh.settled?.cancelled || (delayed ? fresh.settled : result.settled)?.timed_out;
    const change = !fresh ? 'unknown' : this.state.signature === dispatchedFrom.signature ? 'unchanged' : 'changed';
    const match = probe ? (!uncertain && arrival?.status==='ready' ? 'appeared' : 'unverified') :
      !expect ? undefined : uncertain ? 'unverified' : !visible(this.state,expect) ? 'not_seen' :
      visible(dispatchedFrom,expect) ? 'already_visible' : 'appeared';
    // A carousel can also change *after* dispatch. It cannot stand in for
    // an edit echo or for a click on an otherwise unchanged page and link.
    const unrelated=!expect && sent && fresh && this.bundle===safari && change==='changed' &&
      ((args.action==='CLICK' && localTarget(dispatchedFrom,this.state,args)) ||
       (chord==='ENTER' && dispatchedFrom.title===this.state.title &&
        isDeepStrictEqual(visibleRows(dispatchedFrom),visibleRows(this.state))));
    // A live sidebar or a different field changing is not an editor receipt.
    const typed = name==='type_text' || args.action==='TYPE_TEXT';
    const field = typed && (pointer ? focus[0] : dispatchedFrom.controls.find(e=>e.id===args.element));
    const echo = field && !uncertain && this.state.controls.filter(e=>e.id===field.id);
    const after = echo && echo.length===1 && echo[0];
    const verified = field && after && after.role===field.role && after.parent===field.parent &&
      !secure(after) && after.enabled!==false && typeof after.value==='string' && after.value!==field.value &&
      (!pointer || (keyboardFocus(this.state,this.bundle).length===1 && after.focused)) &&
      echoes(field.value,after.value,text);
    const missingEcho=typed ? !verified : !probe && args.action==='SET_VALUE' &&
      !this.state.controls.some(e=>e.id===args.element && e.value===args.value);
    const editorFocus=editor ? (refused ? 'not_sent' : uncertain ? 'unverified' : focusState(this.state)) : undefined;
    const needsCheck=uncertain || missingEcho || (editor && editorFocus!=='verified') ||
      (expect || probe ? match!=='appeared' : !editor && (change!=='changed' || unrelated));
    if (!refused && !repeatable && needsCheck) {
      this.blocked.add(signature);
      if (this.blocked.size > 16) this.blocked.delete(this.blocked.values().next().value!);
    }
    const diagnostic=needsCheck && (probe || options.preflight || (refused && preflightReason));
    return { status:result.status, rechecked:reobserved || undefined, feedback:{ input:refused ? 'not_sent' : wait ? 'none' : sent ? 'sent' : 'unknown',
      ax:change, expect:match, editorFocus, delayed:delayed || reobserved || undefined,
      textEcho:typed ? (refused ? 'not_sent' : verified ? 'verified' : 'unverified') : undefined,
      phase:diagnostic ? (options.phase ?? (destination ? 'navigation' : 'preflight')) : undefined,
      arrival:diagnostic ? (refused ? preflightReason ?? 'preflight_changed' : uncertain ? 'driver_unverified' : arrival?.reason) : undefined,
      tabs:sent ? arrival?.tabs : undefined, frame:sent ? arrival?.frame : undefined,
      check:refused ? 'Review new state.' : needsCheck
        ? 'Unverified. Inspect before continuing; never repeat an uncertain mutation.' : undefined },
      timing, elapsed_ms:result.elapsed_ms, settled:result.settled, parked:result.parked, changes:result.changes, fresh:display };
  }
}
