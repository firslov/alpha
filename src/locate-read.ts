import fs from 'node:fs';
import path from 'node:path';
import type { ToolDefinition } from 'agent-sh';
import { excerpt } from './read-files.js';

// A private capability: no wire argument can turn an ordinary ls into a read.
export const locateKey = Symbol.for('alpha.locate');
type Run = (tool: ToolDefinition, args: Record<string, unknown>, signal: AbortSignal) => ReturnType<ToolDefinition['execute']>;
const fail = (content: string) => ({content,exitCode:1,isError:true});
const stamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const valid = (s: unknown): s is string => typeof s==='string' && !!s.trim() && !/[\x00-\x1f\x7f\ufffd]/.test(s) && Buffer.from(s).toString()===s;

// Only a single directory, literal fragments and up to two stars. No path
// expansion, regexp or recursive traversal. Hidden files are never candidates.
function matcher(pattern: string) {
  const parts=pattern.split('*');
  if (parts.length>3 || !/[\p{L}\p{N}]/u.test(pattern) || /[\\/:?\[\]{}]/.test(pattern) || pattern.startsWith('.')) return;
  if (parts.length===1) return (name:string)=>name===pattern;
  const [prefix,middle='',suffix='']=parts.length===2 ? [parts[0],'',parts[1]] : parts;
  return (name:string)=>name.length>=prefix.length+suffix.length && name.startsWith(prefix) && name.endsWith(suffix) &&
    name.slice(prefix.length,name.length-suffix.length).includes(middle);
}

export function locateRead(ls:ToolDefinition, reader:ToolDefinition, scope:()=>{cwd:string;active:()=>boolean}, run:Run):ToolDefinition {
  return {
    name:'locate_read',readOnly:true,showOutput:false,
    description:'Unknown filename in one workspace directory? Locate and read the sole matching small UTF-8 text in one call. Case-sensitive basename, up to two * wildcards, no subdirectories or dotfiles. Multiple matches: names only. Known path: read_file directly.',
    input_schema:{type:'object',additionalProperties:false,required:['pattern'],properties:{
      pattern:{type:'string',minLength:1,maxLength:255},path:{type:'string',minLength:1,maxLength:4096,description:'Directory (default cwd)'},
      offset:{type:'integer',minimum:1},limit:{type:'integer',minimum:1,maximum:120},
    }},
    async execute(args,_,context) {
      const signal=context?.signal, invalid=fail('Not run: expected a workspace directory and a single filename pattern, offset ≥1, limit 1–120.');
      if (!signal || !args || Object.keys(args).some(k=>!['path','pattern','offset','limit'].includes(k))) return invalid;
      const {path:dir='.',pattern,offset=1,limit=60}=args;
      if (!valid(dir) || dir.length>4096 || !valid(pattern) || pattern.length>255 || pattern.includes('**') ||
          typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<1 || typeof limit!=='number' || !Number.isInteger(limit) || limit<1 || limit>120) return invalid;
      const matches=matcher(pattern);
      if (!matches) return invalid;
      try {
        const {cwd,active}=scope();
        const check=()=>{signal.throwIfAborted();if (!active()) throw Error();};
        check();
        const root=fs.realpathSync.native(cwd), requested=path.resolve(cwd,dir), relative=path.relative(cwd,requested);
        if (relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) return invalid;
        const directory=path.resolve(root,relative);
        const directoryStamp=()=>{
          check();
          if (fs.realpathSync.native(requested)!==directory) throw Error();
          const s=fs.lstatSync(directory,{bigint:true});
          if (!s.isDirectory()) throw Error();
          return stamp(s);
        };
        const before=directoryStamp();
        const stable=()=>{if(directoryStamp()!==before)throw Error();};
        const names:string[]=[];
        let listed=false;
        const list=async (target:string)=>{
          stable();
          if (target!==directory || listed) throw Error();
          let scanned=0;
          for await (const entry of await fs.promises.opendir(directory)) {
            if (++scanned>4096 || signal.aborted) throw Error();
            if (!entry.name.startsWith('.') && matches(entry.name)) {
              if (!valid(entry.name) || /[\\/:]/.test(entry.name)) throw Error();
              names.push(entry.name);
              if (names.length===9) break;
            }
          }
          stable();listed=true;
          return {content:JSON.stringify(names),exitCode:0,isError:false};
        };
        const found=await run(ls,{path:directory,alphaLocated:true,[locateKey]:{list}},signal);
        stable();
        if (!listed || found.isError!==false || found.exitCode!==0 || found.content!==JSON.stringify(names)) throw Error();
        if (names.length!==1) return {content:JSON.stringify({read:false,matches:names.slice(0,8),more:names.length>8}),exitCode:0,isError:false};
        // Preserve the workspace spelling for the native read/edit identity map.
        const file=path.join(requested,names[0]);
        const display=path.join(dir,names[0]);
        const reported=display.startsWith('~/') || path.resolve(cwd,display)!==file ? file : display;
        const unavailable=()=>fail('No text read: expected one small, regular UTF-8 text file without links.');
        if (/\.(?:png|jpe?g|webp|gif|bmp|svgz|ico|avif|tiff?|pdf|zip)$/i.test(file)) return unavailable();
        const stat=fs.lstatSync(file,{bigint:true});
        if (!stat.isFile() || stat.nlink!==1n || stat.size>1048576n) return unavailable();
        const ready=(target:string)=>{
          stable();
          if (target!==file || stamp(fs.lstatSync(file,{bigint:true}))!==stamp(stat)) throw Error();
          return true;
        };
        let consumed=false;
        const text=async (target:string)=>{
          ready(target);
          const fd=await fs.promises.open(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
          try {
            if (stamp(await fd.stat({bigint:true}))!==stamp(stat)) throw Error();
            ready(target);
            const bytes=Buffer.alloc(Number(stat.size)+1);
            const {bytesRead}=await fd.read(bytes,0,bytes.length,0);
            if (bytesRead!==Number(stat.size) || bytes.subarray(0,bytesRead).includes(0)) throw Error();
            const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,bytesRead));
            ready(target);consumed=true;return value;
          } finally {await fd.close();}
        };
        const input={path:file,offset,limit,bypass_cache:true,alphaLocated:true,[locateKey]:{ready,text}};
        const result=await run(reader,input,signal);
        ready(file);
        if (!consumed || result.isError!==false || result.exitCode!==0 || typeof result.content!=='string') return unavailable();
        return {content:JSON.stringify({read:true,path:reported,text:excerpt(result.content)}),exitCode:0,isError:false};
      } catch {
        signal.throwIfAborted();
        return fail('No text returned: directory too large, unavailable, or changed during lookup. Do not retry automatically.');
      }
    },
  };
}
