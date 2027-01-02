import type { ToolDefinition } from 'agent-sh';
import { unicodeSlice } from './unicode.js';

// A hint about file names only. Never infer a schema or a read limit from them.
export function isDatasetListing(text: string): boolean {
  const data = /\.(?:csv|tsv|jsonl|ndjson|log)(?=\r?\n|$)/gi;
  return data.test(text) && data.test(text);
}

// Do not make the model guess which part of the requested range it received.
// Retain complete numbered lines, except when the very first line is too long.
export function excerpt(text: string): string {
  if (text.length <= 4800) return text;
  const end = text.lastIndexOf('\n', 4800);
  if (end > 0) {
    const rest = text.slice(end + 1);
    const next = /^(\d+)\t/.exec(rest);
    if (next) return `${text.slice(0, end)}\n[Excerpt truncated; continue at offset=${next[1]} if needed.]`;
    if (/^\[\d+ more lines, use offset=\d+ to continue\]$/.test(rest)) return text;
  }
  return `${unicodeSlice(text, 0, 4800)}\n[Excerpt truncated within a line; use read_file for this line if needed.]`;
}

type Range = {path: string; offset: number; limit: number};
type Read = (range: Range, signal: AbortSignal) => Promise<{content: unknown; isError?: boolean; exitCode?: number}>;

// A small text-only convenience over the kernel dispatcher, never a second filesystem API.
export function readFiles(read: Read): ToolDefinition {
  return {
    name: 'read_files', readOnly: true,
    description: 'Batch 2–5 known independent text ranges, including specs and source together when paths are known. Parallel, returned in order. No search or paging. Default 60 lines, max 120 each. Single range, long text or images: read_file.',
    input_schema: { type:'object', additionalProperties:false, required:['files'], properties:{files:{type:'array', minItems:2, maxItems:5,
      items:{type:'object', additionalProperties:false, required:['path'], properties:{path:{type:'string',minLength:1,maxLength:4096}, offset:{type:'integer',minimum:1}, limit:{type:'integer',minimum:1,maximum:120}}}}} },
    async execute(args, _, context) {
      const signal = context?.signal;
      const invalid = {content:'Expected 2–5 distinct text file ranges, offset ≥1 and limit 1–120.', exitCode:1, isError:true};
      if (!args || Object.keys(args).some(k=>k!=='files')) return invalid;
      const {files} = args;
      if (!signal || !Array.isArray(files) || files.length < 2 || files.length > 5) return invalid;
      const ranges: Range[] = [];
      for (const file of files) {
        if (!file || typeof file.path !== 'string' || !file.path.trim() || file.path.length > 4096 ||
            Object.keys(file).some(k=>k!=='path' && k!=='offset' && k!=='limit')) return invalid;
        const {path, offset=1, limit=60} = file;
        if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 120 ||
            ranges.some(r=>r.path===path && r.offset===offset && r.limit===limit)) return invalid;
        ranges.push({path,offset,limit});
      }
      signal.throwIfAborted();
      const results = await Promise.all(ranges.map(async range => {
        try {
          const result = await read(range, signal);
          if (typeof result.content === 'string') {
            const text = result.content;
            return {path:range.path, ok:!result.isError && !result.exitCode, text:excerpt(text)};
          }
        } catch { /* Do not expose dispatcher errors or retry. */ }
        return {path:range.path, ok:false, text:'No text returned.'};
      }));
      signal.throwIfAborted();
      const failed = results.some(r=>!r.ok);
      return {content:JSON.stringify(results), exitCode:failed?1:0, isError:failed};
    },
  };
}
