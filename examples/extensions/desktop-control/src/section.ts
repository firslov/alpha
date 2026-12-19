import { Reobserve } from './actions.js';
import { normal, page, readable, type Page } from './safari.js';
import type { Screen } from './plan.js';
import type { Probe } from './route.js';
import { textRows } from './projection.js';

export type Section={from:string;until:string};
export function compileSection(input:any):Section|undefined {
  if (input===undefined) return;
  const exact=(s:unknown)=>typeof s==='string' && s.length>0 && s.length<=160 && normal(s)===s && !/[\p{Cf}\p{Cc}\p{Cs}]/u.test(s);
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>!['from','until'].includes(k)) ||
      !exact(input.from) || !exact(input.until) || input.from===input.until)
    throw new Reobserve('Use two distinct, exact table row headings in section.from and section.until. No input sent.');
  return {from:input.from,until:input.until};
}

type Row={id:string;text:string;cells:string[];bare?:boolean};
const isRow=(e:{role?:string})=>/^(?:AX)?Row$/.test(e.role??'');
// AX clips each descendant separately. A row with only empty native cells
// can straddle a viewport edge. Never treat filtered text as such a row.
function slice(p:Page,from:string,table?:string) {
  if (p.focus) return;
  const labels=textRows(p);
  const grouped=new Map<string,Row[]>();
  const gaps=new Set<string>(), cells=new Map<string,string[]>(), populated=new Set<string>();
  for (const e of p.body) {
    const path=p.path(e), row=path.find(isRow);
    if (!row) continue;
    const cell=/^(?:AX)?Cell$/.test(e.role??'');
    if (cell) {
      if (!cells.has(row.id)) cells.set(row.id,[]);
      cells.get(row.id)!.push(e.id);
    }
    if ((e!==row && (!cell || e.parent!==row.id)) || e.name || e.value!=null) populated.add(row.id);
    // Keep unusable rows as gaps, even if they contain no other text.
    if (!/^(?:AX)?Table$/.test(e.role??'') && readable(e) && (/^(?:AX)?(?:StaticText|Heading|Link|MenuItem|Cell|Row)$/.test(e.role??'') ||
        (!e.name && (typeof e.value!=='string' || !e.value)))) continue;
    for (const a of path) if (isRow(a)) gaps.add(a.id);
  }
  for (const e of p.body) {
    if (!isRow(e)) continue;
    const path=p.path(e), owner=path.find(a=>/^(?:AX)?Table$/.test(a.role??''));
    if (!owner) continue;
    if (!grouped.has(owner.id)) grouped.set(owner.id,[]);
    const safe=!gaps.has(e.id) && path.every(readable);
    const text=safe ? labels.get(e)??'' : '';
    const bare=safe && !text && cells.has(e.id) && !populated.has(e.id);
    grouped.get(owner.id)!.push({id:e.id,text,cells:cells.get(e.id)??[],bare});
  }
  // After scrolling, the first heading may leave the viewport but cannot
  // move to a different table or become ambiguous on the final reread.
  const matches=[...grouped].filter(([,rows])=>rows.some(r=>r.text===from));
  if (matches.length>1 || (table && matches.length && table!==matches[0][0])) return;
  table??=matches[0]?.[0];
  if (!table) return;
  const rows=grouped.get(table);
  if (!rows?.length) return;
  return {table,rows};
}

export const hasStart=(p:Page,bounds:Section)=>!!slice(p,bounds.from);

type Guard=(screen:Screen)=>boolean;
const awaitingRows={status:'pending',reason:'timeout_rows'} as const;
const sameCells=(a:Row,b:Row)=>a.cells.length>0 && a.cells.length===b.cells.length && a.cells.every((id,i)=>b.cells[i]===id);

// WebKit may rebuild row wrappers. Only bridge by the exact same ordered AX
// cells in two or more rows, never by a repeated title or matching text alone.
function overlap(prior:Row[],rows:Row[],seen:Set<string>) {
  const at=prior.findIndex(r=>r.id===rows[0].id || sameCells(r,rows[0]));
  if (at<0 || prior.length-at>=rows.length) return 0;
  const tail=prior.slice(at);
  // Only the leading edge can have lost all descendants. A second, fully
  // readable anchor must still join the same suffix; don't drop the edge.
  const clipped=rows[0].bare ? 1 : 0;
  if (clipped && (!sameCells(tail[0],rows[0]) || tail.length<2)) return 0;
  if (tail.some((r,i)=>i>=clipped && r.text!==rows[i].text)) return 0;
  if (tail.every((r,i)=>r.id===rows[i].id && (sameCells(r,rows[i]) || (!r.cells.length && !rows[i].cells.length)))) return tail.length;
  return tail.length-clipped>=2 && tail.every((r,i)=>sameCells(r,rows[i]) && (r.id===rows[i].id || !seen.has(rows[i].id))) ? tail.length : 0;
}

export async function collectSection(start:Page,bounds:Section,scroll:(guard:Guard,probe:Probe)=>Promise<Screen|undefined>,confirm:(guard:Guard)=>Promise<boolean>) {
  const {from,until}=bounds;
  let current=slice(start,from),scrolls=0;
  const incomplete=(reason:string)=>({status:'incomplete' as const,reason,scrolls});
  if (!current) return incomplete('No unique starting table');
  const table=current.table, collected:Row[]=[];
  const ids=new Set<string>();
  let room=8190, deferred:Row|undefined;
  const read=(s:Screen)=>{
    const p=page(s);
    return p && p.key===start.key ? slice(p,from,table) : undefined;
  };
  const header=current.rows.slice(0,current.rows.findIndex(r=>r.text===from));
  const remember=(r:Row)=>{ids.add(r.id);for(const id of r.cells)ids.add(id);};
  const reused=(r:Row)=>ids.has(r.id) || r.cells.some(id=>ids.has(id));
  for (;;) {
    const frame=JSON.stringify(current.rows);
    const guard=(s:Screen)=>JSON.stringify(read(s)?.rows)===frame;
    let rows=current.rows;
    if (rows.filter(r=>r.text===until).length>1 || rows.filter(r=>r.text===from).length>1) return incomplete('Ambiguous headings');
    let index=rows.findIndex(r=>r.text===from);
    if (!collected.length) {
      if (index<0 || header.some(r=>r.text===until)) return incomplete('Unordered headings');
      header.forEach(remember);
    } else {
      // Some tables keep the exact same column header pinned across scrolls.
      if (header.length && JSON.stringify(rows.slice(0,header.length))===JSON.stringify(header)) rows=rows.slice(header.length);
      if (!rows.length) return incomplete('No new rows');
      index=overlap(collected,rows,ids);
      if (!index) {
        const stop=incomplete(rows[0].bare ? 'Unverified clipped leading row' : 'No stable overlap or no progress');
        const end=rows.findIndex(r=>r.text===until);
        // Preserve disjoint visible fragments for inspection only, never as lines.
        const tail=rows.slice(0,end+1);
        if (deferred || end<2 || tail.some(r=>!r.text || reused(r) || r.text===from) || collected.length+tail.length>200) return stop;
        const observations=[collected,tail].map(part=>part.map(r=>r.text));
        if (Buffer.byteLength(JSON.stringify(observations))>8192 || !await confirm(guard)) return stop;
        return {...stop,observations};
      }
      if (deferred && (!rows[index].text || !sameCells(deferred,rows[index]) || deferred.id!==rows[index].id))
        return incomplete('Unverified clipped trailing row');
      deferred=undefined;
      // Retain already verified text, but track the current row wrappers.
      // Never patch the raw frame: preflight and final reread compare that.
      for (let i=0;i<index;i++) {
        const saved=collected[collected.length-index+i];
        remember(rows[i]); saved.id=rows[i].id;
      }
    }
    for (const r of rows.slice(index)) {
      if (reused(r) || (collected.length && r.text===from)) return incomplete('Missing, changed or repeated row');
      // A bottom edge is a promise, not data. The next screen must expose
      // that exact row and its cells immediately after the verified overlap.
      if (r.bare && r===rows.at(-1)) { deferred=r; break; }
      if (!r.text) return incomplete('Missing, changed or repeated row');
      collected.push({...r}); remember(r);
      room-=Buffer.byteLength(JSON.stringify(r.text))+1;
      if (collected.length>200 || room<0) return incomplete('Table output limit');
      if (r.text===until) {
        if (collected.length<3 || !await confirm(guard)) return incomplete('Empty or changed final segment');
        return {status:'bounded' as const,lines:collected.map(x=>x.text),scrolls};
      }
    }
    if (scrolls>=3) return incomplete('End not seen within scroll limit');
    // A carousel or the first frames of smooth scrolling are not progress.
    const previous=current.rows;
    const next=await scroll(guard,s=>{
      const visible=read(s)?.rows;
      if (!visible) return {status:'stop',reason:'table_changed'};
      // Matching text alone can delay, never prove, a scroll. A bare edge
      // seen during motion must reappear in order, just like a deferred row
      // from the prior viewport. Don't lose a conflict while waiting.
      const conflict={status:'stop',reason:'row_changed'} as const;
      const edge=deferred;
      if (edge && !visible.some(r=>r.id===edge.id && sameCells(edge,r))) return conflict;
      const fresh=visible.filter(r=>!reused(r));
      const sameText=visible.length===previous.length && visible.every((r,i)=>r.text===previous[i].text);
      const body=header.length && JSON.stringify(visible.slice(0,header.length))===JSON.stringify(header)
        ? visible.slice(header.length) : visible;
      // Clipping can only explain the edges, never a known internal hole
      // that a subsequent frame might scroll out of sight.
      if (body.some((r,i)=>r.bare && i>0 && i<body.length-1)) return conflict;
      // Identical text may be a repaint, or a real advance through repeated
      // rows. Only a stable suffix overlap can distinguish the latter.
      if (fresh.some(r=>!r.bare) && (!sameText || (body.length && overlap(collected,body,ids)))) return {status:'ready'};
      // Any previously seen ID must belong to a complete, known row. A
      // single recycled cell is neither a new edge nor proof of continuity.
      let offset:number|undefined;
      for (const [position,r] of body.entries()) {
        if (!reused(r)) continue;
        const index=collected.findIndex(x=>x.id===r.id || sameCells(x,r));
        // All anchors must agree, including the number of positions between
        // them. A newly inserted row with the same label is not a repaint.
        offset ??= index-position;
        if (index<0 || index-position!==offset) return conflict;
        const old=collected[index];
        if ((old.id!==r.id && ids.has(r.id)) || (!r.bare && old.text!==r.text)) return conflict;
        if ((old.cells.length || r.cells.length) && !sameCells(old,r)) return conflict;
      }
      // A complete repaint with no shared IDs can only delay the scroll.
      // With a known offset, however, an entirely new row cannot occupy a
      // previously verified slot, even if all its labels are unchanged.
      if (sameText && offset!==undefined) {
        for (let i=Math.max(0,-offset);i<body.length && offset+i<collected.length;i++) {
          if (!reused(body[i])) return conflict;
        }
      }
      if (!sameText && fresh.length) {
        if (fresh.length!==1 || fresh[0]!==visible.at(-1)) return conflict;
        // A new clipped edge must follow the last collected row. The next
        // screen cannot retroactively repair a gap between these anchors.
        if (offset!==undefined && offset+body.length-1!==collected.length) return conflict;
        deferred=fresh[0];
      }
      return awaitingRows;
    });
    if (!next) return incomplete('Scroll not verified');
    scrolls++;
    current=read(next);
    if (!current) return incomplete('Page, focus or table changed');
  }
}
