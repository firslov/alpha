import type { ToolDefinition } from 'agent-sh';
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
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
const basename = /^[\w-][\w.-]{0,119}\.json$/;
const validName = (name:string) => basename.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name);
function destination(root: string, name: string) {
  if (!validName(name)) throw Error();
  const file = path.join(root, name);
  if (fs.lstatSync(file, {throwIfNoEntry:false})) throw Error();
  return file;
}

// Reject malformed plans before prompting, then recheck at dispatch after any advice.
// Only edit_batch has the private receipt needed to run its optional check alone.
const editGuard = Symbol.for('alpha.editCheck');
function checkedPlan(args: Record<string, unknown>) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args,'command')) return;
  const {command, onSuccess, path:output} = args;
  if (!commandOK(command)) return;
  const guard = Reflect.get(args,editGuard), confirm = Reflect.get(args,planCheck);
  // The kernel also marks edit_file + checked_run batches. Only edit_batch sets planCheck.
  const marked = args.alphaGuarded === true, internal = confirm !== undefined;
  if (marked && typeof guard?.ready !== 'function') return;
  if (internal && (!marked || typeof confirm !== 'function')) return;
  const size = Object.keys(args).length - Number(marked);
  if (size === 1 && internal && onSuccess === undefined && output === undefined) return {command,confirm,guard};
  if (size !== 2) return;
  if (Object.hasOwn(args,'onSuccess') && commandOK(onSuccess) && output === undefined) return {command,onSuccess,confirm,guard};
  if (!internal && Object.hasOwn(args,'path') && typeof output === 'string' && validName(output) && onSuccess === undefined)
    return {command,output,guard};
}

// One async slot across sessions; bind each plan to its own bridge, never to wire arguments.
// Clear it even if advice short-circuits or defers dispatch beyond the call's lifetime.
type Grant = {owner:CheckScope; plan:NonNullable<ReturnType<typeof checkedPlan>>; source:Record<string,unknown>; cwd:string};
const pending = new AsyncLocalStorage<{grant?:Grant}>();
export class CheckScope {
  prepare(source:Record<string,unknown>, cwd:string) {
    const plan = checkedPlan(source);
    if (!plan) return {isError:true as const,exitCode:1,content:'Check not run: expected command and exactly one of onSuccess or path (valid .json basename). Nothing started by checked_run. Inspect prior receipts; do not replay edits.'};
    const slot:{grant?:Grant} = {grant:{owner:this,plan,source,cwd}};
    return {run:async (next:()=>Promise<unknown>) => {
      try { return await pending.run(slot,next); }
      finally { slot.grant = undefined; }
    }};
  }
  claim(args:Record<string,unknown>, cwd:string) {
    const slot = pending.getStore();
    if (slot?.grant?.owner !== this) return;
    const state = slot.grant;
    slot.grant = undefined;
    const plan = checkedPlan(args), expected = state.plan;
    if (!plan || state.cwd !== cwd || plan.command !== expected.command || plan.output !== expected.output ||
        plan.onSuccess !== expected.onSuccess || plan.confirm !== expected.confirm || plan.guard !== expected.guard) return;
    return {plan,source:state.source};
  }
}

/** Explicit two-step plans only. No generated shell, implicit retries or background jobs. */
export function checkedRun(cwd: () => string, available: (write: boolean) => boolean, run: Run, guardedEdits: () => boolean, scope: CheckScope): ToolDefinition {
  return {
    name:'checked_run', modifiesFiles:true, showOutput:false,
    get description() {
      const batch = guardedEdits() ? ' Alone or last after only edit_file calls in the same reply; all edits must succeed.' : '';
      return 'Single command: use bash. Requires command + exactly one of onSuccess or path. '
        + 'onSuccess: independent check after exit 0. For authorized logs stream, aggregate, cross-check and exclusively write in command, then verify. '
        + 'OR path: print JSON only (object/array ≤16 KiB, no stderr); tool creates NEW cwd .json, verify separately. '
        + 'Foreground 60s each; separate approvals. No extra authority, ordinary reads, background or retries.' + batch;
    },
    // Required command + exactly two known fields expresses XOR without a root union (step-5).
    input_schema:{type:'object',additionalProperties:false,required:['command'],minProperties:2,maxProperties:2,properties:{
      command:{type:'string',minLength:1,maxLength:32768},onSuccess:{type:'string',minLength:1,maxLength:32768},path:{type:'string',pattern:basename.source,maxLength:125},
    }},
    async execute(args, _, ctx) {
      const signal = ctx?.signal;
      const grant = scope.claim(args,cwd());
      if (!signal || !grant) return {content:'Check not run: missing or changed plan. Inspect prior receipts; do not replay.',isError:true,exitCode:1};
      const {command, onSuccess, output, confirm, guard} = grant.plan;
      const write = typeof output === 'string';
      const steps: {exit:number|null; ok:boolean; text?:string}[] = [];
      const receipt = (ok:boolean, status:string, details = {}) => ({content:JSON.stringify({steps,status,...details}),isError:!ok,exitCode:ok?0:1});
      let phase = 'preflight';
      try {
        const root = fs.realpathSync.native(cwd());
        const check = () => {
          signal.throwIfAborted();
          // Detach may install a stop guard on the original object after a shallow copy.
          if (Reflect.get(grant.source,editGuard) !== guard || Reflect.get(args,editGuard) !== guard ||
              (guard && !guard.ready(args)) || !available(write) || root !== fs.realpathSync.native(cwd())) throw Error();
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
          const ok = onSuccess === undefined || await step(onSuccess) !== undefined;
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
