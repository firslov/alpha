import type { Control } from './actions.js';
import { caption, normal, readable, type Page } from './safari.js';

// AX exposes labels and current text separately, e.g. name='Score', value='88'.
const content=(e:Control)=>/^(?:AX)?(?:StaticText|Heading|Cell)$/.test(e.role??'') &&
  typeof e.value==='string' && normal(e.value) || caption(e);

// Model-facing only. Keep original controls (and their full paths) locally;
// do not turn a text match, hidden frame or background tab into an action ID.
export function pageControls(p:Page, expect?:string) {
  const exact:Control[]=[], partial:Control[]=[], links:Control[]=[], fields:Control[]=[], text:Control[]=[];
  for (const e of p.body) {
    if (e===p.focus) continue;
    if (e.actions?.includes('SET_VALUE') && /^(?:AX)?(?:TextArea|TextField|SearchField|ComboBox)$/.test(e.role??'')) {
      fields.push(e); continue;
    }
    const label=caption(e), value=content(e);
    if (!label || !p.path(e).every(readable)) continue;
    if (expect && (label===expect || value===expect)) exact.push(e);
    else if (expect && (label.includes(expect) || value.includes(expect))) partial.push(e);
    else if (e.actions?.includes('CLICK')) links.push(e);
    else if (/^(?:AX)?(?:StaticText|Heading|Cell)$/.test(e.role??'')) text.push(e);
  }
  const byClick=(a:Control,b:Control)=>Number(!!b.actions?.includes('CLICK'))-Number(!!a.actions?.includes('CLICK'));
  return [...(p.focus?[p.focus]:[]),...exact.sort(byClick),p.url,...partial.sort(byClick),...fields,...links,...text];
}

// Read only the accessible main document. Preserve AX row boundaries for
// schedules/tables. Never use query text to select controls for input.
export function textRows(p:Page) {
  const rows=new Map<Control,string[]>(), labels=new Map<Control,string>();
  const children=new Map<Control,string[]>();
  for (const e of p.body) {
    if (!/^(?:AX)?(?:StaticText|Heading|Link|MenuItem|Cell)$/.test(e.role??'')) continue;
    const label=content(e);
    if (label && p.path(e).every(readable)) labels.set(e,label);
  }
  // A cell or link can repeat its children's text. Suppress only an
  // equivalent summary, not identical scores belonging to separate cells.
  for (const [e,label] of labels) {
    const parent=p.path(e).slice(1).find(a=>labels.has(a));
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent,[]);
    children.get(parent)!.push(label);
  }
  const repeated=new Set<Control>();
  for (const [e,parts] of children) if (parts.join(' ')===labels.get(e)) repeated.add(e);
  for (const [e,label] of labels) {
    if (repeated.has(e)) continue;
    const path=p.path(e);
    const row=path.find(a=>/^(?:AX)?Row$/.test(a.role??'')) ?? path.reverse().find(a=>repeated.has(a)) ?? e;
    if (!rows.has(row)) rows.set(row,[]);
    rows.get(row)!.push(label);
  }
  return new Map(Array.from(rows,([row,parts])=>[row,parts.join(' ')]));
}

export function pageText(p:Page,query?:string) {
  const needle=query && normal(query).toLowerCase(), lines:string[]=[];
  let room=8190, omitted=0;
  for (const line of textRows(p).values()) {
    if (needle && !line.toLowerCase().includes(needle)) continue;
    const size=Buffer.byteLength(JSON.stringify(line))+1;
    if (size>room) { omitted++; continue; }
    lines.push(line); room-=size;
  }
  return {lines,omitted:omitted || undefined};
}
