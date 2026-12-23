// agent-sh ships its official extension as TypeScript, not an exported JS entry.
// Compile the pinned sources at build time (also for packaged/offline clients).
// Never load project scripts/role files in the Hub or edit node_modules here.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function adapt(text, before, after) {
  const n = text.indexOf(before);
  if (n < 0 || text.indexOf(before, n + before.length) >= 0)
    throw Error(`agent-sh subagents integration changed: ${before.slice(0, 70)}`);
  return text.slice(0, n) + after + text.slice(n + before.length);
}

function embed(text) {
  // Keep native spec validation, fan-out, job/finished tables, role resolution,
  // scheduling, transcripts, structured results and the actual model loop.
  // Scope checks must run even on the no-model, read-only resume path.
  for (const [before, after] of [
    ['activate(ctx: ExtensionContext & AgentContext)', 'activate(ctx: ExtensionContext & AgentContext, host)'],
    ['const agents = discoverAgents([bundledDir]);', 'const agents = discoverAgents([bundledDir]);\n    if (host) return host.roles(agents);'],
    ['const id = prior?.id ?? finished.nextId();', 'let id = prior?.id ?? host.namespace(finished.nextId());'],
    ['const name = spec.agent ?? "ad-hoc";', 'const name = spec.agent ?? "ad-hoc";\n      if (prior) host.check(spec, !!given.task);'],
    // A host-approved typed stage uses the extension's own submit_result and
    // early stop. For acceptance, validate the original fields before coercion.
    ['const text = await runOne(spec, spec.agent ?', `host.bind(spec, id, spec.agent && findAgent(agents, spec.agent), prior);
        const text = spec.schema
          ? (await runTask(spec, { signal, progress: line ?? (() => {}) }, owner)).text
          : await runOne(spec, spec.agent ?`],
    ['const problem = validate(args, params);', 'const problem = validate(given, params) ?? host.accept(given, ctl.signal);'],
    // Preserve partial progress, but never report exhaustion as a successful completion.
    ['isError: !r.ok };', 'isError: !r.ok || !!r.stopped, cancelled: r.cancelled };'],
    ['isError: results.every(r => !r.ok)', 'isError: done === 0, cancelled: cancelled === results.length'],
    // Only the individual task's own stop is a TaskCancelled. Never abort the
    // shared job to convey this, or infer it from provider errors or output.
    ['async function runSpecs(', 'class TaskCancelled extends Error {}\n\n  async function runSpecs('],
    ['type Outcome = { ok: boolean;', 'type Outcome = { ok: boolean; cancelled?: boolean;'],
    ['throw own.signal.aborted && !signal?.aborted ? new Error(CANCELLED_BY_USER) : err;',
      `if (own.signal.aborted && !signal?.aborted) {
        progress?.("cancelled");
        throw new TaskCancelled(CANCELLED_BY_USER);
      }
      throw err;`],
    ['if (own.signal.aborted && !signal?.aborted) throw new Error(CANCELLED_BY_USER);',
      'if (own.signal.aborted && !signal?.aborted) throw new TaskCancelled(CANCELLED_BY_USER);'],
    ['line?.(`failed: ${message}`);\n        return { ok: false, text: `Subagent error: ${message}`, name };',
      `host.failed(err);
        if (err instanceof TaskCancelled) {
          return { ok: false, cancelled: true, text: CANCELLED_BY_USER, name };
        }
        line?.(\`failed: \${message}\`);
        return { ok: false, text: \`Subagent error: \${message}\`, name };`],
    [' : " (failed)";', ' : r.cancelled ? " (cancelled)" : " (failed)";'],
    ['const failed = results.filter(r => !r.ok).length;', `const cancelled = results.filter(r => r.cancelled).length;
    const failed = results.filter(r => !r.ok && !r.cancelled).length;`],
    ['${failed ? `, ${failed} failed` : ""}.`;', '${cancelled ? `, ${cancelled} cancelled` : ""}${failed ? `, ${failed} failed` : ""}.`;'],
    // Pre-validate *all* scoped references before launching any siblings or a background job.
    ['const work = (signal?: AbortSignal, progress?: (line: string) => void) => runSpecs(specs, agents, signal, progress, owner);',
      `for (const s of specs) if (s.resume) host.check(finished.get(s.resume).spec, !!s.task);
      const work = (signal, progress) => host.withPolicy(signal, specs, scoped => runSpecs(specs, agents, scoped, progress, owner));`],
    // Resolve capacity before publishing a task. A local wait can now reject on
    // either parent or task cancellation; settle the row but release only a grant.
    ['const task = taskStore.open(extra.owner, given.label ?? given.agent ?? "ad-hoc",', `const capacity = host.capacity(spec);
    const slot = slotFor(capacity, def);
    const short = (s: string) => s.replace(/[\\p{Cc}\\p{Cf}\\s]+/gu, " ").trim().match(/^.{0,80}/u)![0];
    const label = [short(given.label ?? given.agent ?? "ad-hoc"), short(given.task)].filter(Boolean).join(" · ");
    const task = taskStore.open(extra.owner, label,`],
    ['const slot = slotFor(spec, def);\n    await slot.acquire();', 'let heldLocal = false;'],
    ['const globalKey = globalSlots.keyFor(spec.provider, spec.model ?? def?.model);', `await slot.acquire(runSignal);
      heldLocal = true;
      const globalKey = globalSlots.keyFor(capacity.provider, capacity.model);`],
    ['slot.release();', 'if (heldLocal) slot.release();'],
    ['text = await runSubagent({', 'text = await host.invoke(runSubagent, given, () => host.namespace(finished.nextId()), { reportActivity: task.activity, nativeTaskId: task.id,'],
    ['steer: () => [...userSteers.splice(0), ...(extra.steer?.() ?? [])],', `steer: () => {
          const consumed = userSteers.splice(0);
          if (consumed.length) ctx.bus.emit('alpha:steer-consumed', { id: task.id, count: consumed.length });
          return [...consumed, ...(extra.steer?.() ?? [])];
        },`],
    ['if (meta.messages) finished.add(', 'if (meta.messages) id = host.retainedId(spec);\n        if (meta.messages && id) finished.add('],
    ['const agents = loadAgents();\n      const unknown', 'const agents = loadAgents();\n      host.validate(specs);\n      const unknown'],
  ]) text = adapt(text, before, after);
  return text;
}

module.exports = function buildNativeSubagents(root, outDir, checkOnly) {
  const base = path.join(root, 'node_modules/agent-sh/examples/extensions/subagents');
  const dest = path.join(outDir, 'native-subagents');
  if (!checkOnly) fs.mkdirSync(path.join(dest, 'agents'), {recursive: true});
  for (const name of ['index', 'agents', 'args', 'control', 'describe', 'finished', 'global-slots', 'models', 'python', 'runs', 'schema', 'semaphore', 'tasks', 'workflows', 'write-roots']) {
    let source = fs.readFileSync(path.join(base, name + '.ts'), 'utf8').replace(/\r\n/g, '\n');
    if (name === 'index') source = embed(source);
    if (name === 'tasks') {
      source = adapt(source, 'export interface TaskReporter {', 'export interface TaskReporter {\n  readonly id: string;');
      source = adapt(source, 'return {\n      running()', 'return {\n      id: snap.id,\n      running()');
    }
    if (name === 'global-slots') {
      // A provider:model key is not a legal Windows directory (colon, reserved
      // device names). Keep the upstream POSIX layout for shared CLI pools.
      source = adapt(source, 'key.replace(/[^A-Za-z0-9_.:-]+/g, "_")',
        `process.platform === "win32" || key === "." || key === ".." ? "pool-" + Buffer.from(key).toString("hex") : key.replace(/[^A-Za-z0-9_.:-]+/g, "_")`);
    }
    if (name === 'semaphore') {
      // Upstream checks abort only *after* waiting. Unlink a cancelled waiter
      // immediately, without creating a second pool or losing the next grant.
      source = adapt(source, 'acquire(): Promise<void> {', 'acquire(signal?: AbortSignal): Promise<void> {\n    signal?.throwIfAborted();');
      source = adapt(source, 'return new Promise(resolve => this.waiting.push(resolve));', `return new Promise((resolve, reject) => {
      const grant = () => { signal?.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => {
        const i = this.waiting.indexOf(grant);
        if (i !== -1) this.waiting.splice(i, 1);
        reject(signal.reason);
      };
      this.waiting.push(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });`);
    }
    const result = ts.transpileModule(source, { fileName: name + '.ts', reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    if (result.diagnostics?.length) throw Error(`${name}: ${result.diagnostics[0].messageText}`);
    if (!checkOnly) fs.writeFileSync(path.join(dest, name + '.js'), result.outputText);
  }
  for (const name of ['review-loop', 'research']) {
    const file = path.join(base, 'workflows', name + '.ts');
    const {outputText} = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    if (!checkOnly) fs.writeFileSync(path.join(dest, name + '.js'), outputText);
  }
  if (!checkOnly) for (const role of ['plan', 'explore', 'reviewer', 'research', 'worker']) {
    const name = path.join('agents', role + '.md');
    fs.copyFileSync(path.join(base, name), path.join(dest, name));
  }
};
