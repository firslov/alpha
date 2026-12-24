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
    hunks.apply(kernel, require('./patches/subagent-request-retry.json'), 'subagent request retry');
    hunks.apply(kernel, require('./patches/model-stream-retry-owner.json'), 'model stream retry owner');
    hunks.apply(kernel, require('./patches/tool-cancel-settlement.json'), 'tool cancel settlement');
    hunks.apply(kernel, contextBudget, 'alpha native context budget');
    // Host policy is specific to foreground requests; standalone runs retain their own options.
    hunks.apply(kernel, { files: ['src/agent/agent-loop.ts', 'dist/agent/agent-loop.js'].map(path => {
      const pad = path.endsWith('.ts') ? '    ' : '        ';
      return { path, hunks: [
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
    hunks.apply(kernel, require('./patches/shell-exit-cleanup.json'), 'Shell exit cleanup');
    // A hub can have hundreds of live bridges. Share one exit hook between
    // active job tables; idle conversations must not retain process listeners.
    hunks.apply(kernel, require('./patches/background-job-lifetime.json'), 'background job lifetime');
    hunks.apply(kernel, require('./patches/background-job-cancellation.json'), 'background job cancellation');
    hunks.apply(kernel, require('./patches/tool-call-codec.json'), 'provider tool-call codec');
    hunks.apply(kernel, require('./patches/file-tool-guidance.json'), 'file tool guidance');
    return count;
  });
}
module.exports = { apply, applyAll };
if (require.main === module) {
  const count = applyAll();
  console.log(`Codex Windows login patch: ${count ? 'applied' : 'verified'}`);
}
