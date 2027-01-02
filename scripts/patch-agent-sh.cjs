#!/usr/bin/env node
// Apply the compatibility deltas still needed with the pinned kernel release.
const fs = require('node:fs');
const path = require('node:path');
const hunks = require('./patch-kernel-hunks.cjs');
const patch = require('./patches/codex-windows-login.json');
const contextBudget = require('./patches/ashub-context-budget.json');
function apply(root = path.resolve(__dirname, '../node_modules/agent-sh'), spec = patch, label = 'Codex Windows login') {
  // Validate every target before touching any file. Unknown upstream code must
  // fail the build instead of silently shipping an unpatched authentication path.
  const updates = spec.files.map(({ path: relative, before, after, previous }) => {
    const file = path.join(root, relative);
    const source = fs.readFileSync(file, 'utf8');
    if (source.split(after).length === 2 && !source.includes(before)) return null;
    const candidates = Array.isArray(previous) ? previous : previous ? [previous] : [];
    const from = candidates.find(version => source.includes(version)) ?? before;
    if (source.split(from).length !== 2 || source.includes(after)) {
      throw new Error(`Cannot apply ${label} patch to ${relative}; review the kernel update.`);
    }
    return { file, source: source.replace(from, after) };
  }).filter(Boolean);
  return hunks.publishUpdates(updates, label);
}
function applyAll(project = path.resolve(__dirname, '..'), kernel = path.join(project, 'node_modules/agent-sh')) {
  return require('./patch-integration-kernel.cjs').configure(project, kernel, () => {
    const count = apply(kernel);
    hunks.apply(kernel, require('./patches/provider-refresh.json'), 'provider refresh');
    hunks.apply(kernel, require('./patches/provider-admission.json'), 'provider admission');
    const refresh = require('./patches/provider-request-body.json');
    hunks.apply(kernel, { files: refresh.files.map(entry => ({ ...entry, hunks: entry.hunks.map(hunk => ({
      ...hunk, compatibleAfter: hunk.after.replace('model: prev.id, requestBody', 'model: prev.id, provider: prev.provider, requestBody'),
    })) })) }, 'provider request body refresh');
    hunks.apply(kernel, require('./patches/openrouter-catalog-lifecycle.json'), 'OpenRouter catalog lifecycle');
    hunks.apply(kernel, require('./patches/codex-summary-boundaries.json'), 'Codex summary boundaries');
    hunks.apply(kernel, require('./patches/codex-reference.json'), 'Codex reference prefix');
    hunks.apply(kernel, require('./patches/codex-cache-prefix.json'), 'Codex cacheable instructions');
    hunks.apply(kernel, require('./patches/codex-tail.cjs'), 'Codex HTTP tail reuse');
    // Keep the exact previous target as the upgrade anchor. The interactive
    // host streams output immediately; a child instead buffers its own reply.
    const upgrade = (spec,change) => ({files:spec.files.map(file=>({...file,hunks:file.hunks.map(h=>{
      const after=change(h.after);
      return after===h.after ? h : {...h,previous:h.after,after};
    })}))});
    const retry = upgrade(require('./patches/subagent-request-retry.json'), source=>source
      .replace('const requireCompleteToolCalls =', (line,offset) => {
        const pad=source.slice(source.lastIndexOf('\n',offset)+1,offset);
        return [
          'const foreground = !signal.aborted && this.handlers.hasBase?.("conversation:request-history");',
          'if (foreground && pendingToolCalls.length && (!finishReason || finishReason === "length" || finishReason === "content_filter"))',
          '  throw new Error("Incomplete model tool-call response; nothing dispatched.");',line,
        ].join('\n'+pad);
      })
      .replace('if (requireCompleteToolCalls) throw new Error("Subagent tool call contained invalid JSON arguments.");',
        'if (foreground || requireCompleteToolCalls) throw new Error("Model tool call contained invalid JSON arguments.");'));
    hunks.apply(kernel, retry, 'model tool-call integrity and subagent request retry');
    hunks.apply(kernel, require('./patches/model-stream-retry-owner.json'), 'model stream retry owner');
    hunks.apply(kernel, require('./patches/tool-cancel-settlement.json'), 'tool cancel settlement');
    // A normal TCP EOF after tool_use is not a Messages stop signal. Let the
    // proxy publish its usual partial, non-retryable error instead of a fake success.
    const finish='const finish = (this.stopReason && FINISH[this.stopReason]) ?? (this.toolCount ? "tool_calls" : "stop");';
    hunks.apply(kernel,{files:['src/agent/extensions/anthropic-provider/translate.ts','dist/agent/extensions/anthropic-provider/translate.js'].map(path=>({
      path,hunks:[{before:finish,after:`if (this.toolCount && !this.stopReason) throw new Error("Incomplete Anthropic tool-call response.");\n${path.endsWith('.ts')?'    ':'        '}${finish}`}],
    }))},'Anthropic tool-call completion');
    // Nested catch blocks in the TS kernel cannot use `typeof this` here.
    // Infer from the local prepare closure, retaining the previous installed hunk.
    hunks.apply(kernel, upgrade(contextBudget,source=>source
      .replace('let revised: ReturnType<typeof this.prepareModelRequest>', 'let revised: ReturnType<typeof prepare>')
      .replace('let received = false;', 'let received = false, displayed = false;')
      .replace('() => { received = true; }','(visible = false) => { received = true; displayed ||= visible; }')
      .replace('markReceived: () => void','markReceived: (visible?: boolean) => void')), 'alpha native context budget');
    // Private, non-wire callback for checked_run only. Intercepted and background
    // commands must never look like successful foreground executions.
    hunks.apply(kernel, { files: ['src/agent/tools/bash.ts','dist/agent/tools/bash.js'].map(path => {
      const pad = path.endsWith('.ts') ? '      ' : '            ';
      const spawn = 'const { session, done } = executeCommand({';
      const finish = 'let content = session.truncated';
      return { path, hunks: [
        {before:'if (args.run_in_background === true && opts.background) {', after:
          `if (args.alphaGuarded === true && (!Reflect.get(args, Symbol.for("alpha.checkedRun")) || args.run_in_background === true)) throw new Error("Command not run: missing foreground guard");\n${pad}if (args.run_in_background === true && opts.background) {`},
        {before: spawn, after: `const checked = Reflect.get(args, Symbol.for("alpha.checkedRun"));\n${pad}checked?.start(command, opts.getCwd(), timeout);\n${pad}${spawn}`},
        {before: 'const started = Date.now();', after: `checked?.observe(session.process);\n${pad}const started = Date.now();`},
        {before: finish, previous:`checked?.finish(session.exitCode, session.truncated, session.spawnFailed);\n${pad}${finish}`,
          after:`if (checked) await checked.finish(session.exitCode, session.truncated, session.spawnFailed);\n${pad}${finish}`},
      ] };
    }) }, 'foreground command receipts');
    // Host policy is specific to foreground requests; standalone runs retain their own options.
    hunks.apply(kernel, { files: ['src/agent/agent-loop.ts', 'dist/agent/agent-loop.js'].map(path => {
      const pad = path.endsWith('.ts') ? '    ' : '        ';
      return { path, hunks: [
        // Inline protocols extract fenced calls only after the stream has closed.
        { before: 'fullResponseText += text;', after:
          `if (toolCalls.length && !streamedToolCalls.length && this.handlers.hasBase?.("conversation:request-history") && (!result.finishReason || result.finishReason === "length" || result.finishReason === "content_filter")) throw new Error("Incomplete model tool-call response; nothing dispatched.");\n${pad}  fullResponseText += text;` },
        { before: 'if (displayText) {', after: `if (displayText) {\n${pad.repeat(3)}markReceived(true);` },
        { before: '// Retryable transient error — backoff',
          after: `if (displayed && this.handlers.hasBase?.("conversation:request-history")) throw e;\n${pad.repeat(2)}// Retryable transient error — backoff` },
        { before: 'let first = true;', after: 'let first = true, iteratorDone = false;' },
        { before: 'define("agent:dispose", () => this.dispose());',
          after: `define("agent:reasoning-cut", () => this.reasoningCut);\n${pad}define("agent:dispose", () => this.dispose());` },
        { before: 'const firstByteMs = this.runState?.options.firstByteTimeoutMs ?? 0;',
          after: 'const firstByteMs = this.runState?.options.firstByteTimeoutMs ?? this.handlers.call("agent:first-byte-timeout", this.activeModel) ?? 0;' },
      ] };
    }) }, 'host request policy');
    // Only a recorded, solitary success is eligible. The host can echo a
    // confirmed result as the final answer without a second provider request.
    // Stay inside the normal loop so queued input, cancel and settlement win.
    hunks.apply(kernel, { files: ['src/agent/agent-loop.ts', 'dist/agent/agent-loop.js'].map(path => {
      const unit = path.endsWith('.ts') ? '  ' : '    ';
      const pad = unit.repeat(3);
      const before = `${pad}if (!signal.aborted && await options.shouldStop?.()) {`;
      const hook = [
        'if (!signal.aborted && !this.steerQueue.length && toolCalls.length === 1 && recordedResults.length === 1 &&',
        '    !recordedResults[0].isError && this.handlers.hasBase?.("conversation:tool-final")) {',
        '  const answer = this.handlers.call("conversation:tool-final", recordedResults[0], toolCalls[0].argumentsJson);',
        '  if (typeof answer === "string" && answer && !signal.aborted && !this.steerQueue.length) {',
        '    this.toolProtocol.recordAssistant(this.conversation, answer, []);',
        '    runResult.text = fullResponseText += answer;',
        '    runResult.finalText = answer;',
        '    options.onMessage?.({ role: "assistant", content: answer });',
        '    this.bus.emit("conversation:message-appended", { role: "assistant", content: answer });',
        '    this.bus.emitTransform("agent:response-chunk", { blocks: [{ type: "text", text: answer }] });',
        '    if (!this.steerQueue.length) break;',
        '  }',
        '}',
      ].map(line => pad + line).join('\n');
      const append = (line, extra) => ({ before: line, after: `${line}\n${extra}` });
      const fixed = hook.replace('const answer = this.handlers.call("conversation:tool-final", recordedResults[0], toolCalls[0].argumentsJson);',
        `let answer;\n${pad}  try { answer = this.handlers.call("conversation:tool-final", recordedResults[0], actualArgs); } catch { /* continue the normal loop */ }`);
      // Only this host-confirmed echo is a delivery. Persist its type in
      // private metadata and emit it on the same chunk, never on model text.
      const marked = fixed.replace('recordAssistant(this.conversation, answer, []);',
        'recordAssistant(this.conversation, answer, [], { meta: { ashubDelivery: true } });')
        .replace('{ blocks: [{ type: "text", text: answer }]', '{ delivery: true, blocks: [{ type: "text", text: answer }]');
      return { path, hunks: [
        append('define("agent:dispose", () => this.dispose());', `${unit.repeat(2)}define("agent:can-steer", () => !!this.abortController && !this.abortController.signal.aborted && this.acceptingSteer);`),
        // Match receipts and file-resolution telemetry by call ID. A name
        // match would attribute every parallel read to the first file.
        ...[4, 5, 6].map(depth => {
          const before = `\n${unit.repeat(depth)}const tc = toolCalls.find(t => t.id === r.callId || t.name === r.toolName);`;
          return { before, after: before.replace(' || t.name === r.toolName', '') };
        }),
        append('const batchTotal = toolCalls.length;', `${pad}let actualArgs;`),
        append('args = normalizeToolArgs(args, tool.input_schema);', `${pad}${unit}if (batchTotal === 1) actualArgs = args;`),
        { before, previous: `${hook}\n${before}`, after: `${fixed}\n${before}`, compatibleAfter: `${marked}\n${before}` },
        { before: fixed, after: marked },
        { before: 'return fullResponseText;', after: `this.acceptingSteer = false;\n${unit.repeat(2)}return fullResponseText;` },
      ] };
    }) }, 'host-confirmed tool final');
    hunks.apply(kernel, {files: [{path:'src/agent/events.ts', hunks:[{
      before:'"agent:response-chunk": { blocks: ContentBlock[] };',
      after:'"agent:response-chunk": { blocks: ContentBlock[]; delivery?: true };',
    }]}]}, 'host-confirmed delivery event type');
    hunks.apply(kernel, require('./patches/checked-batch.cjs'), 'verified edit and check batch');
    hunks.apply(kernel, require('./patches/shell-exit-cleanup.json'), 'Shell exit cleanup');
    // Seed the executor's existing cache with the host's verified Unicode path.
    // Other shells and installations without Git keep the kernel's own probe.
    hunks.apply(kernel, { files: [
      ['src/utils/executor.ts', 'let cachedBashPath: string | null | undefined;',
        'export function setWindowsBashPath(file: string) { if (process.platform === "win32") cachedBashPath = file; }'],
      ['dist/utils/executor.js', 'let cachedBashPath;',
        'export function setWindowsBashPath(file) { if (process.platform === "win32") cachedBashPath = file; }'],
      ['dist/utils/executor.d.ts', 'export declare function findBash(): string | null;',
        'export declare function setWindowsBashPath(file: string): void;'],
    ].map(([path, before, setter]) => ({ path, hunks: [{ before, after: before + '\n' + setter }] })) }, 'Unicode Windows Git Bash');
    // A hub can have hundreds of live bridges. Share one exit hook between
    // active job tables; idle conversations must not retain process listeners.
    hunks.apply(kernel, require('./patches/background-job-lifetime.json'), 'background job lifetime');
    hunks.apply(kernel, require('./patches/background-job-cancellation.json'), 'background job cancellation');
    hunks.apply(kernel, require('./patches/tool-call-codec.json'), 'provider tool-call codec');
    hunks.apply(kernel, require('./patches/tool-arguments.cjs'), 'per-response tool argument guard');
    hunks.apply(kernel, require('./patches/file-tool-guidance.json'), 'file tool guidance');
    // Each offset starts a new rg process. Sort files (not individual lines) so
    // matches and context stay together, including across the default page cut.
    hunks.apply(kernel, { files: ['src/agent/tools/grep.ts','dist/agent/tools/grep.js'].map(path => {
      const indent = path.endsWith('.ts') ? '  ' : '    ';
      const pad = indent.repeat(3);
      return { path, hunks: [
        { before: 'import { executeArgv }', after: 'import { finished } from "node:stream/promises";\nimport { executeArgv }' },
        { before: '["--color=never"]', after: '["--color=never", "--sort=path"]' },
        { before: [
          '// If neither -A nor -B specified, use --max-count to limit per-file',
          'if (contextBefore == null && contextAfter == null) {',
          indent + 'rgArgs.push("--max-count=50");',
          '}',
        ].join('\n' + indent.repeat(4)), after: '// A per-file cutoff silently drops matches before global pagination.' },
        // The executor resolves on exit, before pipes necessarily drain. Its
        // capped output is a suffix, never a valid origin for an offset.
        { before: 'await done;', after: [
          'const child = session.process;',
          'await done;',
          'if (!session.spawnFailed && (session.exitCode ?? -1) < 2) {',
          '  const incomplete = { content: "Incomplete grep output (limit or interruption). Narrow the search; offsets are unavailable.", exitCode: 1, isError: true };',
          '  if (child?.stdout && child.stderr && (!child.stdout.readableEnded || !child.stderr.readableEnded)) {',
          '    const signal = AbortSignal.timeout(1000);',
          '    try { await Promise.all([child.stdout, child.stderr].map(pipe => finished(pipe, { signal, cleanup: true }))); }',
          '    catch { child.stdout.destroy(); child.stderr.destroy(); return incomplete; }',
          '  }',
          '  if (session.truncated || session.exitCode == null || session.exitCode < 0) return incomplete;',
          '}',
        ].join('\n'+pad) },
        { before: 'const lines = output.split("\\n");', after: 'const lines = output.split("\\n");\n'+pad+'if (lines.at(-1) === "") lines.pop();' },
      ] };
    }) }, 'stable grep pagination');
    hunks.apply(kernel, require('./patches/locate-read.cjs'), 'bounded directory and text discovery');
    return count;
  });
}
module.exports = { apply, applyAll };
if (require.main === module) {
  const count = applyAll();
  console.log(`Codex Windows login patch: ${count ? 'applied' : 'verified'}`);
}
