// Keep the host policy local to each foreground / child transport attempt.
const factory = 'Reflect.get(this.llmClient, Symbol.for("alpha.toolArgumentGuard"))?.(this.toolProtocol.mode)';
const files = ['ts', 'js'].flatMap(ext => {
  const ts = ext === 'ts', unit = ts ? '  ' : '    ', dir = ts ? 'src' : 'dist';
  const append = (before, depth, extra) => ({before, after: `${before}\n${unit.repeat(depth)}${extra}`});
  const prepend = (before, depth, extra) => ({before, after: `${extra}\n${unit.repeat(depth)}${before}`});
  const feed = 'streamFilter.feed(delta.content)';
  const signature = 'feed(chunk: string): string';
  const guarded = 'feed(chunk: string, onTool?: (part: string, closed: boolean) => void): string';
  const flush = 'const out = this.collapseNewlines(this.buf);';
  return [{ path: `${dir}/agent/agent-loop.${ext}`, hunks: [
    append(`const pendingToolCalls${ts ? ': PendingToolCall[]' : ''} = [];`, 2, `const argumentGuard = ${factory};`),
    {before:feed, after:'streamFilter.feed(delta.content, argumentGuard?.inline)'},
    // After codec remapping, before allocating a sparse slot or appending.
    prepend('if (!pendingToolCalls[idx]) {', ts ? 5 : 6,
      'argumentGuard?.push(idx, tc.function?.name, tc.function?.arguments);'),
    // Stop only the attempt. Use normal iterator cleanup and report any usage
    // already received, then rethrow before flushing, recording or dispatching.
    {before:`// On abort, fall through with whatever was accumulated so far.\n${unit.repeat(3)}if (!signal.aborted)`,
      after:`if (argumentGuard?.failure) { attempt.abort(); pendingToolCalls.length = 0; }\n${unit.repeat(3)}else if (!signal.aborted)`},
    prepend('if (streamFilter) {', 2, 'if (!signal.aborted) argumentGuard?.finish();'),
    append('const toolCalls = signal.aborted ? [] : extractedToolCalls;', 3,
      `if (toolCalls.length && (this.toolProtocol.mode === "inline" || this.toolProtocol.mode === "deferred")) ${factory}?.extracted(toolCalls);`),
  ] }, { path: `${dir}/agent/tool-protocol.${ext}`, hunks: [
    ...(ts ? [';', ' {'].map(end => ({before:signature+end, after:guarded+end})) : [{before:'feed(chunk) {',after:'feed(chunk, onTool) {'}]),
    append(ts ? 'private inFence = false;' : '    inFence = false;', 1,
      `${ts ? 'private ' : ''}fenceBody = "";\n${unit}${ts ? 'private ' : ''}maybeStray = false;`),
    // A lone ``` may still begin ```tool. Defer stripping only until the
    // next input or flush; keep inline backticks and ordinary prose intact.
    prepend('this.buf += chunk;', 2, 'if (chunk) this.maybeStray = false;'),
    append('if (line === "```") {', 5, [
      'if (onTool && strayIdx + 3 === this.buf.length) {',
      '  raw += this.buf.slice(0, lineStart); this.buf = "```";',
      '  this.maybeStray = true; break;',
      '}',
    ].join('\n'+unit.repeat(5))),
    // While a fence is open, search only new input and the possible split
    // delimiter. Keep the unfinished body for the original flush semantics.
    append('const closeIdx = this.buf.indexOf("```");', 4, [
      'if (onTool) {',
      '  const end = closeIdx >= 0 ? closeIdx : this.buf.length - (this.buf.endsWith("``") ? 2 : this.buf.endsWith("`") ? 1 : 0);',
      '  const part = this.buf.slice(0, end);',
      '  onTool(part, closeIdx >= 0);',
      '  if (closeIdx < 0) { this.fenceBody += part; this.buf = this.buf.slice(end); break; }',
      '  this.fenceBody = "";',
      '}',
    ].join('\n'+unit.repeat(4))),
    {before:flush, after:`const out = this.collapseNewlines(this.maybeStray ? "" : this.fenceBody + this.buf);\n${unit.repeat(2)}this.fenceBody = "";`},
  ] }];
});
module.exports = { files };
