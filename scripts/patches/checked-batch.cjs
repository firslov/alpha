// Explicit edit_file(s) + one final checked_run. Preserve the native tool loop:
// separate permissions, events, read-cache invalidation and one result per ID.
// Keep state local to a single model response; never infer success from tool text.
const files = ['ts','js'].flatMap(ext => {
  const ts = ext === 'ts', prefix = ts ? 'src' : 'dist';
  const pad = ' '.repeat(ts ? 2 : 4);
  const append = (before, depth, code) => ({before,after:before+'\n'+code.split('\n').map(s=>pad.repeat(depth)+s).join('\n')});
  const settle = (active) => `if (editCheck && written && result.exitCode === 0 && result.isError === false && ${active}) {
${pad.repeat(5)}confirmedEdits++;
${pad.repeat(5)}Reflect.deleteProperty(args, Symbol.for("alpha.editCheck"));
${pad.repeat(4)}}
${pad.repeat(4)}let content = result.content;`;
  // Detaching revokes later steps even for a standalone checked_run. Upgrade
  // the previous block as a whole; its original anchor is still present.
  const detach = append('detached = true;',4,`const guard = Reflect.get(args, Symbol.for("alpha.editCheck"));
if (guard) guard.ready = () => false;`);
  // Upgrade each existing guard in place, including kernels predating edit_batch.
  const upgrade = (h,after) => ({before:h.before,previous:h.after,after});
  const effective = h => upgrade(h,h.after.replaceAll('toolCalls[confirmedEdits]','resolved[confirmedEdits]'));
  const classify = h => upgrade(h,h.after.replaceAll('toolCalls.', 'resolved.').replace('const editCheck',
    `const resolved = toolCalls.map(c => this.toolProtocol.rewriteToolCall(c));\n${pad.repeat(3)}const editCheck`));
  const validate = h => upgrade(h,h.after.replace('(editCheck || tc.name === "checked_run")',
    '(editCheck || tc.name === "checked_run" || (tc.name !== "edit_batch" && this.handlers.hasBase?.("conversation:request-history")))'));
  const guarded = h => upgrade(h,h.after.replace('if (editCheck) Object.defineProperty',
    `if (editCheck) args.alphaGuarded = true;\n${pad.repeat(4)}if (editCheck) Object.defineProperty`)
    .replace('configurable: true','enumerable: true, configurable: true'));
  const loop = {path:`${prefix}/agent/agent-loop.${ext}`,hunks:[
    append('define("agent:snapshot", () => this.snapshot());',2,'define("agent:checked-batch", () => true);'),
    // A plan owns its response. Nested steps share the turn guard; detach revokes
    // it using the existing non-wire editCheck hook, even during approval.
    append('define("agent:checked-batch", () => true);',2,'define("agent:edit-plan", () => true);'),
    append('define("agent:edit-plan", () => true);',2,'define("agent:edit-plan-v2", () => true);'),
    append('// Check for validation errors from rewrite (e.g., wrong extension params)',4,`if ((hasEditPlan || tc.name === "edit_batch") && (batchTotal !== 1 || !hasEditPlan)) {
  collectedResults.push({callId: tc.id, toolName: tc.name, isError: true, content: "Not run: edit_batch must be the only call."});
  return;
}`),
    append('// Normalize against the tool\'s input_schema: some LLMs stringify',4,`if (tc.name === "edit_batch" && (!args || typeof args !== "object" || Array.isArray(args))) {
  collectedResults.push({callId: tc.id, toolName: tc.name, isError: true, content: "Not run: expected an edit plan object."});
  return;
}`),
    append('// Execute via handler — extensions can advise to add safe-mode,',4,`if (tc.name === "edit_batch") Object.defineProperty(args, Symbol.for("alpha.editCheck"), { value: {
  ready: () => !signal.aborted && !this.steerQueue.length && this.handlers.call("cwd") === currentCwd
} });`),
    append('let content = result.content;',4,`if (tc.name === "edit_batch") {
  const plan = Reflect.get(args, Symbol.for("alpha.editCheck"));
  if (plan) plan.ready = () => false;
}`),
    {...detach, previous:detach.after, after:detach.after+'\n'+pad.repeat(4)+
      'else if (name === "checked_run") Object.defineProperty(args, Symbol.for("alpha.editCheck"), { value: { ready: () => false } });'},
    classify(append('const collectedResults = batch.results;',3,`const editCheck = batchTotal > 1 && toolCalls.some(c => c.name === "checked_run") && toolCalls.some(c => c.name === "edit_file");
const ordered = editCheck && toolCalls.every((c, i) => c.name === (i === batchTotal - 1 ? "checked_run" : "edit_file"));
let confirmedEdits = 0;`)),
    {...append('let confirmedEdits = 0;',3,'const hasEditPlan = resolved.some(c => c.name === "edit_batch");'),
      previous:append('let confirmedEdits = 0;',3,'const hasEditPlan = toolCalls.some(c => this.toolProtocol.rewriteToolCall(c).name === "edit_batch");').after},
    effective(append('tc = this.toolProtocol.rewriteToolCall(tc);',4,`const ready = () => ordered && !signal.aborted && !this.steerQueue.length &&
  this.handlers.call("cwd") === currentCwd && toolCalls[confirmedEdits]?.id === tc.id && toolCalls[confirmedEdits].name === tc.name;
if (editCheck && !ready()) {
  collectedResults.push({callId: tc.id, toolName: tc.name, isError: true,
    content: "Not run: expected confirmed edits then one final checked_run in an unchanged turn. Inspect receipts; do not replay."});
  return;
}`)),
    // Display metadata is requested before validation, even for JSON null.
    {before:'return JSON.parse(tc.argumentsJson);', after:'return JSON.parse(tc.argumentsJson) ?? {};'},
    {before:'const detail = tool?.formatCall?.(args);', after:'const detail = tool?.formatCall?.(args ?? {});'},
    // JSON.parse accepts scalars. Reject them before normalization, attaching a
    // guard or dispatching a tool; preserve the receipts of earlier calls.
    // Validate all foreground tools, including optional-argument extensions.
    // Keep the edit_batch-specific failure receipt from the following guard.
    validate(append(`\n${pad.repeat(5)}args = JSON.parse(tc.argumentsJson);`,5,`if ((editCheck || tc.name === "checked_run") && (!args || typeof args !== "object" || Array.isArray(args))) {
  collectedResults.push({callId: tc.id, toolName: tc.name, isError: true,
    content: "Not run: expected tool arguments to be a JSON object."});
  return;
}`)),
    guarded(append('if (batchTotal === 1) actualArgs = args;',4,`let written = false;
if (editCheck) Object.defineProperty(args, Symbol.for("alpha.editCheck"), {
  configurable: true, value: { ready, written: () => { written = true; } }
});`)),
    // Do not retain the turn closure in rawInput history. A detached tool may
    // still be executing; keep its guard in place so it cannot start new work.
    {before:'let content = result.content;', previous:settle('ready()'),
      after:settle('Reflect.get(args, Symbol.for("alpha.editCheck"))?.ready()')},
  ]};
  const write = 'await fs.writeFile(absPath, finalContent);';
  const edit = {path:`${prefix}/agent/tools/edit-file.${ext}`,hunks:[{
    // A lossy UTF-8 decode would silently corrupt unmatched bytes on rewrite.
    before:'const content = await fs.readFile(absPath, "utf-8");',after:[
      'const bytes = await fs.readFile(absPath);',
      'const content = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes);',
    ].join('\n'+pad.repeat(4)),
  },{
    before:write,previous:['const check = Reflect.get(args, Symbol.for("alpha.editCheck"));',
      'if (check && !check.ready()) throw new Error("Edit not run: batch changed during approval");',write,'check?.written();'].join('\n'+pad.repeat(4)),
    after:[
      'const check = Reflect.get(args, Symbol.for("alpha.editCheck"));',
      'if (args.alphaGuarded === true && !check) throw new Error("Edit not run: missing plan guard");',
      'if (check && !check.ready(absPath,args)) throw new Error("Edit not run: batch changed during approval");',
      write,
      'check?.written();',
    ].join('\n'+pad.repeat(4)),
  }]};
  return [loop,edit];
});
module.exports = {files};
