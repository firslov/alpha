import type { ToolDefinition } from 'agent-sh';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { captureBytes } from './evidence-check.js';

export interface ReviewInput { stage: string; path: string; sha256: string }
type EvidenceFile = Omit<ReviewInput,'sha256'> & {sha256?: string};
type Range = {path:string; from:number; to:number};

// Validate only metadata before approval. Range paths are labels, never more files to open.
export function reviewCoverage(files: EvidenceFile[], ranges: Range[]) {
  const safe = (s:string) => typeof s==='string' && s.length<=240 && !/[\\:\x00-\x1f\x7f]/u.test(s) &&
    s.trim()===s && s.split('/').every(p=>p && p!=='.' && p!=='..' && p.toLowerCase()!=='.git');
  if (!Array.isArray(files) || !files.length || files.length>8 ||
      files.some(f=>!f || Object.keys(f).some(k=>!['stage','path','sha256'].includes(k)) ||
        !safe(f.path) || typeof f.stage!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(f.stage) ||
        (f.sha256!==undefined && (typeof f.sha256!=='string' || !/^[0-9a-f]{64}$/.test(f.sha256)))) ||
      new Set(files.map(f=>f.stage)).size!==files.length || new Set(files.map(f=>f.path)).size!==files.length ||
      !Array.isArray(ranges) || !ranges.length || ranges.length>64 || ranges.some(r=>!r ||
        Object.keys(r).some(k=>!['path','from','to'].includes(k)) || !safe(r.path) ||
        !Number.isSafeInteger(r.from) || !Number.isSafeInteger(r.to) || r.from<1 || r.to<r.from))
    throw Error('Invalid review files or line ranges');
  return (root:string, resolve:(file:string)=>string) => {
    const spans = new Map<string,Range[]>();
    for (const r of ranges) spans.set(r.path,[]);
    const inputs=files.map(({stage,path,sha256})=>{
      resolve(path);
      const {source,hash}=captureBytes(root,path,4*1024*1024,0);
      if (sha256!==undefined && hash!==sha256) throw Error('Review input changed');
      const text=new TextDecoder('utf-8',{fatal:true}).decode(source);
      if (text.includes('\0')) throw Error('Expected text evidence');
      const lines=text.split(/\r?\n/); if (lines.at(-1)==='') lines.pop();
      spans.get(path)?.push({path,from:1,to:lines.length});
      // Count actual contiguous numbered rows, not the excerpt's claimed size.
      for (let i=0;i<lines.length;i++) {
        const match=/^=== (.+) (\d+) (\d+)$/.exec(lines[i]!);
        if (!match) continue;
        const name=match[1]!,from=Number(match[2]),to=Number(match[3]);
        if (!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from) continue;
        let n=from;
        while (n<=to && lines[i+1]?.startsWith(`${n} `)) { n++; i++; }
        // A requested excerpt may run past EOF. Credit only its observed prefix.
        if (n>from) spans.get(name)?.push({path:name,from,to:n-1});
      }
      return {stage,path,sha256:hash};
    });
    for (const parts of spans.values()) parts.sort((a,b)=>a.from-b.from);
    const missing=ranges.filter(({path,from,to})=>{
      let next=from;
      for (const part of spans.get(path)!) {
        if (part.from>next) break;
        next=Math.max(next,part.to+1);
        if (next>to) return false;
      }
      return true;
    });
    return missing.length ? {missing} : {inputs};
  };
}

// Never probe a model-supplied path before approval. Callers first apply the
// same workspace guard as native read_file, including drive and link checks.
export function verifyInputs(root: string, inputs: ReviewInput[], resolve: (file: string) => string) {
  const files = new Map<string, string>();
  for (const item of inputs) {
    const target = resolve(item.path);
    const current = captureBytes(root, item.path, 4 * 1024 * 1024, 0);
    if (current.hash !== item.sha256 || files.has(target)) throw Error('Review input changed');
    files.set(target, current.version);
  }
  return files;
}

export function reviewFailure(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const e = error as Error & {status?:number; type?:string; code?:string; cause?:{code?:string;cause?:{code?:string}};
    headers?:Headers; error?:{retryable?:boolean;partial?:boolean;status?:number}};
  if (e.headers?.get?.('x-should-retry') === 'false' || e.error?.retryable === false || e.error?.partial) return;
  const proxy = e.type === 'codex_proxy_error' || e.type === 'anthropic_proxy_error';
  const status = e.status ?? (proxy && e.error?.retryable ? e.error.status : undefined);
  if (status === 429 || status === 502 || status === 503 || status === 504) return 'provider_unavailable';
  if (status !== undefined) return;
  const code = e.code ?? e.cause?.code ?? e.cause?.cause?.code;
  if (['ECONNRESET','UND_ERR_SOCKET','ENETUNREACH','EAI_AGAIN','ETIMEDOUT','ECONNREFUSED'].includes(code ?? '')) return 'transport_error';
  if (error.name === 'TimeoutError') return 'timeout';
}

// Only the project broker supplies a contract. The authoritative parser is
// shared with ledger acceptance; a model cannot supply or replace it.
export interface ReviewContract {
  count: number;
  inputs?: ReviewInput[];
  revision?: {resolution: string; failed: string[]; required: string[]};
  evidenceOf?: {binding:string; inputCount:number; revision?:ReviewContract['revision']};
  recoverOnce?: boolean;
  recoveryBinding?: string;
  validate(summary: string): string | null;
}

export function reviewLimits(reviewer: boolean, count = 0) {
  if (!reviewer) return { maxIterations: 8, budgetTokens: 2500 };
  if (!count) return { maxIterations: 12, budgetTokens: 4000 };
  if (count < 3) return { maxIterations: 16, budgetTokens: 4000 };
  return { maxIterations: 24, budgetTokens: 6000 };
}

export class ProjectReview {
  readonly schema: ToolDefinition['input_schema'];
  result?: string;
  constructor(private readonly contract: ReviewContract, readonly pendingReads = new Map<string,string>()) {
    const count = contract.count;
    this.schema = { type: 'object', additionalProperties: false, required: ['checks','roundResult'], properties: {
      checks: {type:'array', minItems:count, maxItems:count, items: {
        type:'object', additionalProperties:false, required:['criterion','observation','outcome','evidence'], properties:{
          criterion:{type:'integer', minimum:1, maximum:count}, observation:{type:'string'},
          outcome:{type:'string', enum:['met','unmet','unverified']}, evidence:{type:'string'},
        },
      }},
      roundResult:{type:'object', additionalProperties:false, required:['outcome'], properties:{
        outcome:{type:'string', enum:['met','progress','stalled']}, progressKey:{type:'string'},
      }},
    }};
  }
  // Observe raw submissions before the kernel's schema check. Rejecting an
  // extra field must not give a reviewer another vote on a complete report.
  readonly rejected: string[] = [];
  private original?: string;
  get exhausted() { return this.rejected.length >= 3; }
  instrument(tool: ToolDefinition): ToolDefinition {
    return {...tool, execute: async (args, chunk, execution) => {
      if (this.result || this.exhausted) return {content:'Submission closed.',isError:true,exitCode:1};
      // Lock a complete vote before yielding: several submissions can arrive
      // in one tool batch. Project only for comparison, never for acceptance.
      if (!this.original && Array.isArray(args.checks) && args.checks.length === this.contract.count) {
        const checks = args.checks.map(item => item && ({criterion:item.criterion, observation:item.observation,
          outcome:item.outcome, evidence:item.evidence}));
        const round = args.roundResult as {outcome?:unknown; progressKey?:unknown} | undefined;
        const core = JSON.stringify({checks, roundResult:{outcome:round?.outcome,
          ...(round?.outcome==='progress' ? {progressKey:round.progressKey} : {})}});
        if (!this.contract.validate(core)) this.original = core;
      }
      const response = await tool.execute(args, chunk, execution);
      if (!this.result && !this.exhausted)
        this.rejected.push(createHash('sha256').update(JSON.stringify(args)).digest('hex'));
      return response;
    }};
  }
  accept(value: unknown) {
    if (this.result || this.exhausted) return 'Submission closed.';
    const summary = JSON.stringify(value);
    const error = this.contract.validate(summary);
    if (error) return error;
    // The hash binds a version, not an observation. Each reviewer must see
    // the revised evidence before a passing report can be recorded.
    if (this.pendingReads.size && JSON.parse(summary).checks.every((c:{outcome:string})=>c.outcome==='met'))
      return `Use read_file to check the revised inputs first: ${[...this.pendingReads.values()].join(', ')}`;
    if (this.original && !isDeepStrictEqual(JSON.parse(this.original), value))
      return 'Only remove unsupported fields; keep the original checks and roundResult unchanged.';
    this.result = summary;
    return null;
  }
}
