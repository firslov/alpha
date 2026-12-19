import type { ToolDefinition } from 'agent-sh';

type Range = {path: string; offset: number; limit: number};
type Read = (range: Range, signal: AbortSignal) => Promise<{content: unknown; isError?: boolean; exitCode?: number}>;

// A small text-only convenience over the kernel dispatcher, never a second filesystem API.
export function readFiles(read: Read): ToolDefinition {
  return {
    name: 'read_files', readOnly: true,
    description: 'Read 2–5 independent text excerpts in parallel, in input order. Prefer over serial read_file calls. Default 60 lines, max 120 per file. Use read_file for images or longer ranges.',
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
            return {path:range.path, ok:!result.isError && !result.exitCode,
              text:text.length > 4800 ? text.slice(0,4800)+'\n[Excerpt truncated; narrow the range.]' : text};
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
