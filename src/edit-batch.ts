import type { ToolDefinition } from 'agent-sh';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { commandOK, planCheck } from './checked-run.js';

export const editPath = (cwd:string, file:string) => path.resolve(cwd, file.startsWith('~/') ? os.homedir()+file.slice(1) : file);

const guardKey = Symbol.for('alpha.editCheck');
type Run = (tool: ToolDefinition, args: Record<string,unknown>, signal: AbortSignal) => ReturnType<ToolDefinition['execute']>;
const text = (x: unknown): x is string => typeof x === 'string' && !x.includes('\0') && Buffer.from(x).toString() === x;
const fields = (obj: unknown, keys: string[]) => !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));

// File identity + version, not a second copy of user text. Arm only on successful
// foreground reads. A plan never implicitly refreshes a stale read or retries.
function version(file: string) {
  const s = fs.lstatSync(file,{bigint:true});
  if (!s.isFile() || s.nlink !== 1n) throw Error();
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}
export class EditReads {
  private files = new Map<string,{stamp:string;turn:number}>();
  private turn = 0;
  observe(file: string) {
    const stamp = version(file), turn = this.turn;
    return (cached:boolean) => {
      if (turn!==this.turn || (cached && this.files.get(file)?.stamp!==stamp) || version(file)!==stamp) return;
      this.files.delete(file);
      this.files.set(file,{stamp,turn});
      if (this.files.size>128) this.files.delete(this.files.keys().next().value!);
    };
  }
  newQuery() { this.turn++; }
  matches(file:string) {
    const entry=this.files.get(file);
    return entry?.turn===this.turn && entry.stamp===version(file);
  }
}

export function editBatch(cwd:()=>string, reads:EditReads, editor:ToolDefinition, checker:ToolDefinition,
  available:()=>boolean, run:Run): ToolDefinition {
  const command = {type:'string',minLength:1,maxLength:32768};
  return {
    name:'edit_batch', modifiesFiles:true, showOutput:false,
    description:'Preferred for 2–5 distinct unchanged workspace files read this turn. Call alone. Exact unique replacements in order. Include known verification as command and optional onSuccess (60s each). Normal approvals per file/command. Stops on failure; no rollback or automatic replay.',
    input_schema:{type:'object',additionalProperties:false,required:['edits'],properties:{
      edits:{type:'array',minItems:2,maxItems:5,items:{type:'object',additionalProperties:false,required:['path','old_text','new_text'],properties:{
        path:{type:'string',minLength:1,maxLength:4096},old_text:{type:'string',minLength:1},new_text:{type:'string'},
      }}},command,onSuccess:command,
    }},
    async execute(args,_,ctx) {
      const invalid={content:'Not run: use 2–5 distinct unchanged workspace files read this turn, exact replacements and optional command then onSuccess.',exitCode:1,isError:true};
      if (!ctx?.signal || !fields(args,['edits','command','onSuccess'])) return invalid;
      const {edits,command,onSuccess}=args, signal=ctx.signal;
      const guard=Reflect.get(args,guardKey);
      if (!guard || !Array.isArray(edits) || edits.length<2 || edits.length>5 ||
          (command!==undefined && !commandOK(command)) || (onSuccess!==undefined && (!command || !commandOK(onSuccess)))) return invalid;
      const steps=edits.map(()=> 'not_run');
      let checks:unknown=command===undefined?undefined:'not_run', started=false;
      const finish=(ok:boolean,reason?:string)=>({
        content:JSON.stringify({edits:steps,checks,reason,status:ok?'finished':'stopped; inspect effects, do not replay'}),
        exitCode:ok?0:1,isError:!ok,
      });
      try {
        const base=cwd(), root=fs.realpathSync.native(base);
        const written = new Map<string,string>();
        const ready=()=>!signal.aborted && guard.ready() && base===cwd() && root===fs.realpathSync.native(base) && available() &&
          [...written].every(([file,stamp])=>version(file)===stamp);
        if (!ready()) return invalid;
        const seen=new Set<string>();
        const plan=edits.map(e=>{
          if (!fields(e,['path','old_text','new_text']) || !text(e.path) || !e.path.trim() || e.path.length>4096 ||
              !text(e.old_text) || !e.old_text || !text(e.new_text) || e.new_text===e.old_text) throw Error();
          const file=editPath(base,e.path), real=fs.realpathSync.native(file);
          const relative=path.relative(root,real);
          if (!relative || relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative) ||
              seen.has(real) || !reads.matches(file)) throw Error();
          seen.add(real);
          return {file,real,old_text:e.old_text,new_text:e.new_text};
        });
        for (const [i,{file,real,old_text,new_text}] of plan.entries()) {
          const current=()=>ready() && fs.realpathSync.native(file)===real && reads.matches(file);
          if (!current()) return finish(false);
          started=true;
          steps[i]='unconfirmed';
          // Preserve the guard across a shallow extension copy. A JSON-only
          // copy retains the marker so the native editor refuses the write.
          const input=Object.defineProperty({path:file,old_text,new_text,alphaGuarded:true},guardKey,{enumerable:true,value:{
            ready:(target:string,args:Record<string,unknown>)=>target===file && args.old_text===old_text && args.new_text===new_text && !args.replace_all && current(),
            written:()=>{steps[i]='written'; written.set(file,version(file));},
          }});
          const result=await run(editor,input,signal);
          if (result.isError!==false || result.exitCode!==0 || steps.at(i)!=='written' || !ready()) {
            const message = typeof result.content==='string' ? result.content : '';
            const reason = message.startsWith('Permission denied:') ? 'permission denied' :
              message.startsWith('Error: old_text not found') ? 'old_text not found' : 'edit not confirmed or plan changed';
            return finish(false,reason);
          }
        }
        if (command!==undefined) {
          const input=Object.defineProperty({command,alphaGuarded:true,...(onSuccess===undefined?{}:{onSuccess})},guardKey,
            {enumerable:true,value:{ready:(args:Record<string,unknown>)=>args.command===command && args.onSuccess===onSuccess && !Object.hasOwn(args,'path') && ready()}});
          let confirmed=false;
          Object.defineProperty(input,planCheck,{enumerable:true,value:()=>{confirmed=true;}});
          checks='unconfirmed';
          const result=await run(checker,input,signal);
          // Approval and plan checks can stop dispatch before a JSON receipt exists.
          if (typeof result.content==='string') {
            if (result.isError && result.content.startsWith('Permission denied:')) return finish(false,'check permission denied');
            if (result.isError && result.content.startsWith('Check not run:')) return finish(false,'check plan missing or changed');
            checks=JSON.parse(result.content);
          }
          if (!confirmed || result.exitCode!==0 || result.isError!==false || !ready()) return finish(false);
        }
        return finish(true);
      } catch { return started ? finish(false) : invalid; }
    },
  };
}
