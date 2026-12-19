import { decode, expectation, Reobserve, review, secure, type Control } from './actions.js';
import { chrome, conflict, controlKey, focusConflict, focusError, keyboardFocus, nativeAddress, isModal, isWebArea, page, ready, safari, safariTabs, sameFocus, samePath, sameSubmit, searchField, selected } from './safari.js';
import { trackTabs, type Probe, type Verdict } from './route.js';

export type Step = {action:string; element?:string; value?:string; key?:string; hotkey?:string; direction?:string; expect?:string};
export type Screen = {controls:Control[]; title:string; signature:string; snapshot:string};
const editable = (e:Control) => /^(AX)?(TextField|SearchField|ComboBox|TextArea|Edit)$/i.test(e.role ?? '') && !secure(e) && e.enabled !== false && e.actions?.includes('SET_VALUE');
const invalid = (): never => { throw new Reobserve('Invalid PLAN. Use same-form SET_VALUE steps, optional focus CLICK or Safari MOD+T/L before one field, then optional ENTER; or scroll one direction. No input sent.'); };

// Compile the entire plan against ONE offered projection. Never bind future
// actions to IDs invented by the model or discovered in a new page.
export function compilePlan(input:unknown, bundle:string, before:Screen, offered:Control[]):Step[] {
  if (!Array.isArray(input) || !input.length || input.length>6 || !before.snapshot) return invalid();
  const steps:Step[] = Array.from(input, item => {
    if (!item || typeof item!=='object' || Array.isArray(item) || 'snapshot' in item) return invalid();
    const {args} = decode({...item,snapshot:before.snapshot},false);
    review('act',args,before.controls,offered,before.title);
    const {snapshot:_, ...step} = args;
    return {...step,expect:expectation(item.expect)} as Step;
  });
  if (before.controls.some(e=>isModal(e) || (e.focused && secure(e))))
    throw new Reobserve('PLAN blocked by a dialog or sensitive focus. No input sent.');
  if (steps.every(s=>s.action==='SCROLL' && s.direction===steps[0].direction)) return steps;
  if (bundle===safari && focusConflict(before)) throw new Reobserve(focusError);
  const first=steps[0], last=steps.at(-1)!;
  const focus=first.action==='HOTKEY'||first.action==='CLICK';
  const submit=last.action==='PRESS_KEY' && last.key==='ENTER';
  const edits=steps.slice(focus?1:0,submit?-1:undefined);
  if (!edits.length || ((focus||submit) && edits.length!==1)) return invalid();
  const ids = new Set<string>();
  let parent:string|undefined;
  for (const edit of edits) {
    const [field, duplicate]=before.controls.filter(e=>e.id===edit.element);
    if (edit.action!=='SET_VALUE' || !field || duplicate || !editable(field) || ids.has(field.id)) return invalid();
    if (edits.length>1 && (!field.parent || (parent && field.parent!==parent))) return invalid();
    parent=field.parent;
    ids.add(field.id);
    if (submit && !edit.value?.trim()) return invalid();
    if (submit && /textarea/i.test(field.role ?? '')) {
      if (bundle!==safari || focus) return invalid();
      if (!last.expect) throw new Reobserve('Invalid PLAN: Safari search needs distinctive expect text on ENTER. No input sent.');
      const active=page(before);
      if (!active) throw new Reobserve('Safari page_unverified: cannot verify the active document. No input sent. Observe again.');
      if (active.focus!==field) throw new Reobserve('Safari focus_changed: the search field does not have focus. No input sent. Observe again.');
      if (!searchField(active,field.id)) throw new Reobserve('Safari search_unverified: cannot verify this form submits a search. No input sent. Do not submit separately.');
    }
    if (first.action==='CLICK' && (first.element!==field.id || 'modifier' in first)) return invalid();
    if (first.action==='HOTKEY' && (bundle!==safari || !['MOD+T','MOD+L'].includes(first.hotkey!) || !nativeAddress(before,field))) return invalid();
  }
  return steps;
}

function sameField(a:Control,b:Control) {
  return a.id===b.id && a.name===b.name && a.role===b.role && a.parent===b.parent && editable(b);
}

// A single lease-local proof spans MOD+T, both edits and both submissions.
// Never re-discover a candidate from the current focus after it was pinned.
export function trackNewTab(before:Screen,element:string,strict=true) {
  const base=chrome(before,strict);
  if (!base || base.field.id!==element) return invalid();
  const tabs=trackTabs(before,base,true);
  let id:string|undefined, info:Verdict['tabs'];
  // The address can commit before WebKit detaches the original or start page.
  const priorDocuments=new Set<string>();
  const remember=(s:Screen)=>{
    for (const e of s.controls) if (isWebArea(e)) priorDocuments.add(e.id);
  };
  remember(before);
  const inspect=(after:Screen)=>{
    const frame=chrome(after,strict);
    return frame?.key===base.key ? frame : undefined;
  };
  const pinned=(after:Screen)=>{
    const frame=inspect(after);
    return !!frame && frame.tab.id===id && tabs(after,frame.tab,frame.tabIds,false).state==='new';
  };
  const opening:Probe=after=>{
    remember(after);
    const frame=inspect(after);
    if (!frame) return {status:'stop',reason:'invalid_chrome'};
    const {field,tab,tabIds}=frame;
    const check=tabs(after,tab,tabIds,false);
    if ('info' in check) info=check.info;
    if (check.state==='stop') return {status:'stop',reason:'tab_changed',tabs:info};
    const focus=keyboardFocus(after,safari);
    if (focus.length>1) return conflict('focus_conflict');
    if (focus.length && focus[0]!==field) return conflict('focus_changed');
    if (field.value!=null && field.value!=='') {
      if (field.value!==base.field.value && field.value!=='about:blank') return {status:'stop',reason:'address_occupied'};
      return {status:'pending',reason:'timeout_empty_address',tabs:info};
    }
    if (check.state!=='new') return {status:'pending',reason:check.state==='background'?'timeout_background':'timeout_selection',tabs:info};
    if (!focus.length) return {status:'pending',reason:'timeout_address_focus',tabs:info};
    id=tab.id;
    return {status:'ready',tabs:info};
  };
  return {opening,pinned,priorDocuments,remember,get id(){return id;}};
}

// Preflight a compiled shortcut on the source strip, before MOD+T/L.
// Ignore background titles, not additions/removals or a different selection.
export function shortcutTarget(before:Screen,element:string,remember?:(s:Screen)=>void):Probe {
  return s=>{
    const a=chrome(before), b=chrome(s);
    if (!a || !b || a.field.id!==element || a.key!==b.key || a.tab.id!==b.tab.id ||
        before.controls.find(e=>e.id===a.tab.parent)?.name!==s.controls.find(e=>e.id===b.tab.parent)?.name ||
        JSON.stringify(a.tabIds)!==JSON.stringify(b.tabIds) || controlKey(a.field)!==controlKey(b.field))
      return conflict('tab_or_chrome_changed');
    const first=keyboardFocus(before,safari), last=keyboardFocus(s,safari);
    if (first.length>1 || last.length>1) return conflict('focus_conflict');
    if (!sameFocus(first[0],last[0])) return conflict('focus_changed');
    remember?.(s);
    return ready;
  };
}

// Only the native address sequence compiled after MOD+T/L can use this
// proof. Page content and background titles are not part of that target.
export function addressTarget(before:Screen,element:string,remember?:(s:Screen)=>void) {
  const base=chrome(before);
  if (!base || base.field.id!==element || !base.field.focused || before.controls.some(e=>e.focused && e!==base.field)) return;
  return (s:Screen,expected=base.field.value):Verdict=>{
    const frame=chrome(s);
    if (!frame || frame.key!==base.key || frame.tab.id!==base.tab.id) return {status:'stop',reason:'tab_or_chrome_changed'};
    if ((frame.field.value??'')!==(expected??'')) return {status:'stop',reason:'address_changed'};
    const focus=keyboardFocus(s,safari);
    if (focus.length>1) return conflict('focus_conflict');
    if (focus.length && focus[0]!==frame.field) return conflict('focus_changed');
    // Documents attaching before Enter are not evidence of its destination.
    remember?.(s);
    return frame.field.focused ? {status:'ready'} : {status:'pending',reason:'timeout_address_focus'};
  };
}

// Only a stale echo of the ORIGINAL value can be asynchronous. Even while
// waiting, verify the focus, form and submit action, not unrelated tab titles.
export function verifyEdit(before:Screen,after:Screen,step:Step,next:Step,address?:ReturnType<typeof addressTarget>):Verdict {
  const field=before.controls.find(e=>e.id===step.element);
  const current=after.controls.find(e=>e.id===step.element);
  if (!field || !current) return {status:'stop',reason:'field_changed'};
  if (field.value===step.value) return {status:'stop',reason:'value_unchanged'};
  const echo=current.value!==step.value;
  if (echo && (current.value??'')!==(field.value??'')) return {status:'stop',reason:'value_changed'};
  if (echo && before.signature===after.signature) return {status:'pending',reason:'timeout_value'};
  if (address) {
    const target=address(after,echo ? field.value : step.value);
    if (target.status!=='ready') return target;
  } else if (!canContinue(step,next,before,after,safari,echo)) {
    return conflict(focusConflict(after) ? 'focus_conflict' : 'form_changed');
  }
  return echo ? {status:'pending',reason:'timeout_value'} : {status:'ready'};
}

// A changed AX fingerprint alone is never enough to send the next input.
// Permit suggestion lists in a still-focused search field, not a different
// form. Title changes are harmless only with independent target evidence.
export function canContinue(step:Step,next:Step,before:Screen,after:Screen,bundle?:string,checkingEcho=false): boolean {
  // MOD+T has its own stateful proof; this stateless check cannot authorize it.
  if (step.hotkey==='MOD+T' || after.controls.some(isModal)) return false;
  const focused=keyboardFocus(after,bundle);
  if (focused.some(secure)) return false;
  const selectedBefore=safariTabs(before).filter(selected), selectedAfter=safariTabs(after).filter(selected);
  if (selectedBefore.length && (selectedBefore.length!==1 || selectedAfter.length!==1 ||
      selectedBefore[0].id!==selectedAfter[0].id)) return false;
  if (step.action==='SCROLL') {
    const a=bundle===safari && page(before);
    if (a) {
      const b=page(after);
      return !!b && a.key===b.key && sameFocus(a.focus,b.focus);
    }
    const prior=before.controls.filter(e=>e.focused);
    return before.title===after.title && prior.length===focused.length && prior.every((e,i)=>e.id===focused[i].id);
  }
  if (bundle!==safari && before.title!==after.title) return false;
  const id=step.element ?? next.element;
  const old=before.controls.find(e=>e.id===id);
  const [current, duplicate]=after.controls.filter(e=>e.id===id);
  if (!old || !current || duplicate || !sameField(old,current)) return false;
  const hasFocus=focused.length===1 && focused[0]===current;
  const edited=step.action==='SET_VALUE';
  if (edited && !checkingEcho && (current.value!==step.value || (next.key==='ENTER' && old.value===current.value))) return false;
  if (!edited || next.key==='ENTER') {
    if (!hasFocus) return false;
    if (!edited && (current.value??'')!==(old.value??'')) return false;
    const multiline=/textarea/i.test(current.role??'');
    if (bundle!==safari) return !edited || !multiline;
    // Recheck the page before writing as well as before pressing Enter.
    if (nativeAddress(before,old) && nativeAddress(after,current)) {
      const a=chrome(before,false), b=chrome(after,false);
      return !!a && !!b && a.key===b.key && a.tab.id===b.tab.id;
    }
    const a=page(before), b=page(after);
    if (!a || !b || !samePath(a,b,old,current,edited?'echo':'field')) return false;
    const submit=searchField(a,current.id);
    // Clicking to focus must not silently turn a search into an ordinary
    // text field. A submit-to-keyboard-hint transition needs an actual edit.
    if (!edited) return submit ? submit===searchField(b,current.id) : a.titles===b.titles;
    if (multiline || submit) return sameSubmit(a,b,current.id);
    return a.titles===b.titles;
  }
  if (before.title!==after.title || (!hasFocus && focused.some(e=>!before.controls.some(old=>old.id===e.id && old.focused)))) return false;
  const layout=(list:Control[])=>JSON.stringify(list.map(e=>({...e,focused:undefined,value:e.id===id?undefined:e.value})));
  return layout(before.controls)===layout(after.controls);
}
