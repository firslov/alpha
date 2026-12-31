import type { ToolDefinition } from 'agent-sh';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { unicodeSlice } from './unicode.js';

type Run = (args: {command:string}, signal: AbortSignal) => Promise<{content: unknown; exitCode?: number; isError?: boolean}>;
const limit = 16 * 1024;
// Private receipt for an edit plan. Not a JSON option for standalone checked_run.
export const planCheck = Symbol('confirmed edit plan checks');
export const commandOK = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= 32768 && !x.includes('\0');

// No caller-chosen ancestors, path expansion, implicit mkdir or overwrites.
function destination(root: string, name: string) {
  if (!/^[\w-][\w.-]{0,119}\.json$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)) throw Error();
  const file = path.join(root, name);
  if (fs.lstatSync(file, {throwIfNoEntry:false})) throw Error();
  return file;
}

/** Explicit two-step plans only. No generated shell, implicit retries or background jobs. */
export function checkedRun(cwd: () => string, available: (write: boolean) => boolean, run: Run, guardedEdits: () => boolean): ToolDefinition {
  return {
    name:'checked_run', modifiesFiles:true, showOutput:false,
    get description() {
      const batch = guardedEdits() ? 'For known checks, end an edit_file-only batch with one checked_run in the same reply. Runs only after all edits succeed. ' : '';
      return batch + 'Foreground bash (60s each). Choose one: onSuccess = final check only after exit 0; path = create NEW cwd .json from validated JSON-only stdout (object/array ≤16 KiB; ASCII basename). For authorized logs stream, aggregate, cross-check and exclusively write requested output in one command, then onSuccess. Separate approvals; no extra authority, ordinary reads, background or retries.';
    },
    input_schema:{type:'object',additionalProperties:false,required:['command'],properties:{
      command:{type:'string',minLength:1,maxLength:32768},onSuccess:{type:'string',minLength:1,maxLength:32768},path:{type:'string',maxLength:512},
    }},
    async execute(args, _, ctx) {
      const signal = ctx?.signal;
      const {command, onSuccess, path: output} = args ?? {};
      const write = typeof output === 'string';
      const fail = (content:string) => ({content,isError:true,exitCode:1});
      const confirm = args && Reflect.get(args,planCheck);
      const single = !!confirm && onSuccess===undefined && output===undefined;
      const marked = args?.alphaGuarded === true;
      if (!signal || !commandOK(command) || (marked && !Reflect.get(args,Symbol.for('alpha.editCheck'))) ||
        Object.keys(args).length !== (single?1:2) + Number(marked) ||
        !(single || (write ? Object.hasOwn(args,'path') : Object.hasOwn(args,'onSuccess') && commandOK(onSuccess))))
        return fail('Expected command and exactly one of onSuccess or path. Nothing started.');
      const steps: {exit:number|null; ok:boolean; text?:string}[] = [];
      const receipt = (ok:boolean, status:string, details = {}) => ({content:JSON.stringify({steps,status,...details}),isError:!ok,exitCode:ok?0:1});
      let phase = 'preflight';
      try {
        const root = fs.realpathSync.native(cwd());
        const check = () => {
          signal.throwIfAborted();
          const batch = Reflect.get(args, Symbol.for('alpha.editCheck'));
          if ((batch && !batch.ready(args)) || !available(write) || root !== fs.realpathSync.native(cwd())) throw Error();
        };
        check();
        if (write) destination(root,output);
        const step = async (cmd:string) => {
          check();
          phase = 'command';
          // Only the actual kernel foreground branch can issue this non-JSON receipt.
          let deadline = 0, completed = false, stdoutBytes = 0, stderr = false;
          const stdout: Buffer[] = [];
          let child: import('node:child_process').ChildProcess | undefined;
          const input = Object.defineProperty({command:cmd,alphaGuarded:true},Symbol.for('alpha.checkedRun'),{enumerable:true,value:{
            start(actual:string, dir:string, timeout:number) {
              check();
              if (deadline || cmd !== actual || dir !== cwd() || !(timeout > 0 && timeout <= 60000)) throw Error();
              deadline = performance.now()+timeout;
            },
            observe(process:typeof child) {
              child = process;
              if (!write) return;
              // Compare the original bytes, not two lossy UTF-8 decodings.
              child?.stdout?.on('data',(chunk:Buffer) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes <= limit) stdout.push(chunk);
              });
              child?.stderr?.once('data',() => { stderr=true; });
            },
            async finish(code:number, truncated:boolean, failed:boolean) {
              if (code !== 0 || failed || truncated || child?.exitCode !== 0) return;
              // Executor resolves on exit, before the two pipe buffers necessarily drain.
              if (child.stdout && child.stderr && (!child.stdout.readableEnded || !child.stderr.readableEnded)) {
                const stop = AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.ceil(deadline-performance.now())))]);
                await Promise.all([child.stdout,child.stderr].map(stream => finished(stream,{signal:stop,cleanup:true})));
              }
              completed = performance.now() < deadline;
            },
          }});
          const r = await run(input,signal);
          const text = typeof r.content === 'string' ? r.content : '';
          const ok = completed && r.exitCode === 0 && r.isError === false && typeof r.content === 'string' &&
            (!write || (!stderr && child?.stdout?.readableEnded && child.stderr?.readableEnded &&
              stdoutBytes <= limit && Buffer.concat(stdout).equals(Buffer.from(text))));
          steps.push({exit:Number.isInteger(r.exitCode)?r.exitCode!:null,ok,...(write && ok?{}:
            {text:text.length<=1800?text:'[tail] '+unicodeSlice(text,text.length-1800)})});
          phase = 'between';
          check();
          return ok ? text : undefined;
        };
        const text = await step(command);
        if (text === undefined) return receipt(false,'first failed; next not run');
        if (!write) {
          const ok = single || await step(onSuccess as string) !== undefined;
          if (ok) confirm?.();
          return receipt(ok,ok?'checks finished':'second failed');
        }
        phase = 'validate JSON';
        const bytes = Buffer.byteLength(text); // step verified the exact, bounded UTF-8 bytes.
        const value = JSON.parse(text);
        if (value === null || typeof value !== 'object') throw Error();
        // Preserve the original numeric spelling. Never pass output to a shell.
        check();
        const file = destination(root,output);
        phase = 'exclusive create';
        // Publish verified bytes without ever unlinking the caller's destination.
        // A competing creator wins atomically, even during a failed write.
        const stage = path.join(root, `.alpha-${randomUUID()}.tmp`);
        const fd = fs.openSync(stage,'wx+',0o600);
        try {
          const original = fs.fstatSync(fd,{bigint:true});
          const owned = (name:string) => {
            const entry = fs.lstatSync(name,{bigint:true,throwIfNoEntry:false});
            return entry?.dev === original.dev && entry.ino === original.ino;
          };
          const data = Buffer.from(text), got = Buffer.alloc(bytes+1);
          const verify = (name:string) => {
            if (!owned(name) || fs.readSync(fd,got,0,got.length,0) !== bytes || !got.subarray(0,bytes).equals(data)) throw Error();
          };
          try {
            fs.writeFileSync(fd,data);
            verify(stage);
            fs.linkSync(stage,file);
          } finally {
            if (owned(stage)) fs.unlinkSync(stage);
          }
          // A workspace sync can replace a name during publication. Never
          // certify a different file, or remove a competing destination.
          verify(file);
        } finally { fs.closeSync(fd); }
        return receipt(true,'created',{path:output,bytes,sha256:createHash('sha256').update(text).digest('hex')});
      } catch {
        return receipt(false,`${phase}: stopped; inspect uncertain effects, do not replay`);
      }
    },
  };
}
