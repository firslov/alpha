import fs from "node:fs";
import { setTimeout as delay } from 'node:timers/promises';
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureResultIndex, indexAcceptedReview, queryResult, reviewedResult } from './results.mjs';
import { assertIterationActive, assertIterationRound, currentRound, iterationLimit, iterationStreak, iterationTerminal, iterationView, maxAttemptsPerRound, planEndState, planClosure, normalizeIteration, normalizeRoundResult, roundResult as parseRoundResult, settleRound } from "./iteration.mjs";

function text(value, limit, label) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    value.includes("\0")
  )
    throw Error("无效字段：" + label);
  return value.trim();
}
export function validWriteDirectory(projectRoot, memberCwd, registeredRoot) {
  return !!projectRoot && !!memberCwd && path.relative(projectRoot, memberCwd) === '' &&
    (!registeredRoot || path.relative(registeredRoot, projectRoot) === '');
}
function key(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw Error("工作和步骤编号限 1–64 位字母、数字、横线或下划线");
  return value;
}
const scenarioFields = ["initialState", "action", "expected"];
const isStructured = (criteria) => Array.isArray(criteria) && typeof criteria[0] === "object";
const checkOutcomes = ["met", "unmet", "unverified"];
// A scoped lookup hint, not a credential. The active recipient, sender, attempt
// and host receipt must still match. Fits the host's 100-character key limit.
const reportKey = (work,id) => `pw_${work}_${id.replaceAll('-','')}`;
const reportWork = key => typeof key === 'string' && /^pw_([A-Za-z0-9_-]{1,64})_[a-f0-9]{32}$/u.exec(key)?.[1];
const reportFields = settles => settles ? ['checks','roundResult'] : ['checks'];
function normalizeCriteria(input) {
  if (!Array.isArray(input)) return text(input, 1200, "criteria");
  if (!input.length || input.length > 8) throw Error("验收条件须为 1–8 项");
  const structured = isStructured(input);
  const criteria = Array.from(input, (value) => {
    if (!structured) return text(value, 240, "criterion");
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((name) => !scenarioFields.includes(name)))
      throw Error("结构化条件须统一提供 initialState、action、expected");
    return Object.fromEntries(scenarioFields.map((name) => [name, text(value[name], 240, name)]));
  });
  const keys = structured ? criteria.map((criterion) => JSON.stringify(criterion)) : criteria;
  const characters = structured ? criteria.flatMap((criterion) => Object.values(criterion)) : criteria;
  if (characters.join("\n").length > 1200 || new Set(keys).size !== criteria.length)
    throw Error("验收条件须互不重复，合计最多 1200 字符");
  return criteria;
}
const settlementRule = '单项只按原条件判断。例：本区核验符合要求用 met，整轮因他区新修复未达标用 progress。';
const localReviewFormat = [
  '只读独立核验。仅交 JSON（≤2000 字符，无围栏），例：',
  '{"checks":[{"criterion":1,"observation":"实际观察","outcome":"unverified","evidence":""}],"roundResult":{"outcome":"stalled"}}',
  'checks 从1逐项列证：不符用 unmet；缺证用 unverified 并说明（仅此时 evidence 可空）。' + settlementRule,
  'roundResult.outcome：核实达标 met；未达标有新证据 progress（仅此时附稳定 progressKey：[A-Za-z0-9._:-]{1,96}，禁轮号、时间或随机值）；无进展 stalled。',
].join('\n');
function compileLocal(goal, {id, output, criteria, executor}) {
  if (executor.kind !== 'subagent') return executor;
  const {context, ...compiled} = executor;
  if (context !== 'step' && !isStructured(criteria)) return executor;
  const format = isStructured(criteria) ? localReviewFormat : '证据缺失时标为 unverified。';
  compiled.task = format + '\n' + JSON.stringify({goal, id, output, criteria, task:executor.task});
  if (Buffer.byteLength(compiled.task) > 4000) throw Error('本地步骤上下文超过 4000 字节');
  return compiled;
}
const subagentOptions = {
  context: v => v === 'step',
  agent: v => v === 'reviewer',
  model: v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,127}$/.test(v),
  thinking: v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(v),
  fast: v => typeof v === 'boolean',
  parallel: v => Number.isInteger(v) && v >= 1 && v <= 4,
};
function localExecutor(raw, allowPacket) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('无效的本地执行器');
  if (raw.kind === 'subagent') {
    if (Object.keys(raw).some(k => !['kind','task'].includes(k) && !Object.hasOwn(subagentOptions,k)))
      throw Error('无效的子代理执行器');
    const task = text(raw.task, 4000, 'executor.task');
    if (Buffer.byteLength(task) > 4000) throw Error('本地任务超过 4000 字节');
    const executor = { kind: raw.kind, task };
    for (const [key, valid] of Object.entries(subagentOptions)) {
      if (!Object.hasOwn(raw,key)) continue;
      if (!valid(raw[key])) throw Error('无效字段：executor.' + key);
      executor[key] = raw[key];
    }
    return executor;
  }
  if (raw.kind !== 'python' || Object.keys(raw).some(k=>!['kind','script','input','roles','packet'].includes(k)) ||
      !Array.isArray(raw.roles) || raw.roles.length > 8) throw Error('无效的 Python 执行器');
  const script = raw.script;
  if (typeof script !== 'string' || script.length > 512 || !script.endsWith('.py') ||
      !script.split('/').every(p=>/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(p) && p !== 'node_modules'))
    throw Error('script 需为项目相对的 ASCII .py 文件路径（如 workflows/check.py），不能直接传源码');
  // The host uses the role itself when alias is omitted. Reject impossible
  // bindings before an immutable plan occupies the project's workflow slot.
  const aliases = new Set();
  const roles = raw.roles.map(r => {
    if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(k=>!['role','alias','model'].includes(k))) throw Error('无效的 Python 角色');
    const role = text(r.role,256,'role'), explicit = Object.hasOwn(r,'alias');
    const alias = explicit ? text(r.alias,48,'alias') : role;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(alias) || aliases.has(alias))
      throw Error('Python 角色 alias 必须唯一，以英文字母开头，限 48 位字母、数字、_ 或 -；省略时使用 role');
    aliases.add(alias);
    if (Buffer.byteLength(role) > 256 || !role.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(role)) throw Error('无效的 Python role');
    const model = Object.hasOwn(r,'model') ? text(r.model,256,'model') : undefined;
    if (model && !/^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$/.test(model)) throw Error('无效的 Python model');
    return { role, ...(explicit ? {alias} : {}), ...(model ? {model} : {}) };
  });
  const input = Object.hasOwn(raw,'input') ? raw.input : '';
  if (typeof input !== 'string' || Buffer.byteLength(input) > 2048 || input.includes('\0') || !input.isWellFormed()) throw Error('无效的 Python 输入');
  if (Object.hasOwn(raw, 'packet')) {
    const p = raw.packet;
    if (!allowPacket || !p || typeof p !== 'object' || Array.isArray(p) ||
        Object.keys(p).some(k=>!['path','sha256'].includes(k))) throw Error('不支持或无效的 Python packet');
    if (roles.length) throw Error('Python packet 要求 roles: []');
    if (typeof p.path !== 'string' || p.path.length > 512 || !p.path.endsWith('.json') ||
        !p.path.split('/').every(s=>/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s) && s !== 'node_modules'))
      throw Error('packet.path 需为项目相对的 ASCII .json 文件路径（如 reports/data.json）');
    if (typeof p.sha256 !== 'string' || p.sha256.length !== 64 || /[^0-9a-f]/.test(p.sha256))
      throw Error('packet.sha256 需为 64 位小写十六进制摘要');
    return {kind:raw.kind, script, input, roles, packet:{path:p.path, sha256:p.sha256}};
  }
  return { kind: raw.kind, script, input, roles };
}
export function writeDutyConflict(step, member, root, registeredRoot) {
  if (!step.requiresWrite) return;
  if (member?.projectAccess === 'read-only' || member?.readOnlyContext)
    return `${step.id}：该成员当前仅可只读，不能承担写入步骤`;
  if (!validWriteDirectory(root, member?.cwd, registeredRoot))
    return `${step.id}：写入步骤需要与已登记项目根目录一致的成员工作目录`;
}
function checkWriteDuty(...args) {
  const conflict = writeDutyConflict(...args);
  if (conflict) throw Error(conflict);
}
export function normalizePlan(args, members, allowLocal = false, projectRoot, allowPacket = false) {
  const goal = text(args.goal, 800, "goal");
  if (
    !Array.isArray(args.steps) ||
    !args.steps.length ||
    args.steps.length > 12
  )
    throw Error("一次工作包含 1–12 个步骤");
  const steps = args.steps.map((s) => {
    const local = Object.hasOwn(s, 'executor');
    if (retiredStep(s)) throw Error('不再支持专用评审步骤，请使用普通项目成员');
    if (local ? !allowLocal || Object.hasOwn(s,'member') : !members.has(s.member))
      throw Error(local ? '本地步骤需要宿主支持且不能同时指定成员' : '负责人必须是同项目的其他活动成员');
    const deps = s.dependsOn ?? [];
    if (
      !Array.isArray(deps) ||
      deps.length > 11 ||
      new Set(deps).size !== deps.length
    )
      throw Error("依赖列表无效");
    if (s.requiresWrite !== undefined && (s.requiresWrite !== true || local))
      throw Error('requiresWrite 仅适用于需写入的普通成员步骤');
    const step = {
      id: key(s.id),
      ...(s.title === undefined ? {} : { title: text(s.title, 60, 'title') }),
      ...(local ? { executor: localExecutor(s.executor, allowPacket) } : { member: s.member }),
      ...(s.requiresWrite ? { requiresWrite: true } : {}),
      output: text(s.output, 1200, "output"),
      criteria: normalizeCriteria(s.criteria),
      dependsOn: deps.map(key).sort(),
    };
    if (local) compileLocal(goal, step); // Validate the exact approval text before storing the plan.
    return step;
  });
  const known = new Set(steps.map((s) => s.id));
  if (
    known.size !== steps.length ||
    steps.some((s) => s.dependsOn.some((d) => !known.has(d)))
  )
    throw Error("步骤重复或依赖不存在");
  const ordered = new Set();
  for (let i = 0; i < steps.length; i++)
    for (const s of steps)
      if (s.dependsOn.every((d) => ordered.has(d))) ordered.add(s.id);
  if (ordered.size !== steps.length) throw Error("步骤依赖成环");
  const iteration = normalizeIteration(args.iteration, steps, isStructured);
  return { goal, ...(steps.some(step => step.requiresWrite) && projectRoot ? { writeRoot: projectRoot } : {}),
    ...(iteration ? { iteration } : {}), steps };
}

export function ensurePlanTables(conn) {
  conn.exec('CREATE TABLE IF NOT EXISTS work (project TEXT, owner TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(project,owner,name))');
  conn.exec('CREATE TABLE IF NOT EXISTS work_rounds (project TEXT, owner TEXT, name TEXT, round INTEGER, data TEXT NOT NULL, PRIMARY KEY(project,owner,name,round))');
  ensureResultIndex(conn);
}

export function recordPlan(conn, scope, spec, members, reviewCycle) {
  const existing = conn.prepare("SELECT data FROM work WHERE project=? AND owner=? AND name=?").get(...scope);
  if (existing) {
    const plan = JSON.parse(existing.data);
    if (JSON.stringify(plan.spec) !== JSON.stringify(spec)) throw Error("工作编号已被另一方案使用");
    return snapshot(plan);
  }
  for (const step of spec.steps) {
    if (step.executor) continue;
    const member = members.get(step.member);
    checkWriteDuty(step, member, spec.writeRoot);
  }
  const plan = { generation: randomUUID(), createdAt:Date.now(), autoContinue:!reviewCycle, spec, goal: spec.goal, steps: spec.steps.map(s => ({ ...s, attempts: [] })),
    ...(reviewCycle ? { reviewCycle } : {}),
    ...(spec.iteration ? { iteration: { round:1, streak:0, state:'active', history:[] } } : {}) };
  // Both registration paths hold BEGIN IMMEDIATE. Retire the previous plan and
  // create its successor in one transaction, across all coordinators in the project.
  const [project,owner,name]=scope;
  const replaced=[];
  for (const row of conn.prepare('SELECT owner,name,data FROM work WHERE project=?').iterate(project)) {
    const detached=row.owner!==owner && (!members.has(row.owner) || members.get(row.owner).readOnlyContext);
    const old=JSON.parse(row.data);
    // A detached owner cannot occupy the project. Retire its registered plan
    // atomically so rejoining cannot revive it. Leave receipt-only rows alone.
    if (detached && !old.spec) continue;
    if (planEndState(old)) continue;
    const pending=old.steps.filter(s=>latest(s)&&!latest(s).review);
    const blockedPlan=planBlock(old) || (!readySteps(old).length && old.steps.some(s=>decision(s)==='blocked'));
    if (!detached && (!blockedPlan || pending.length)) {
      if (row.owner !== owner) throw Error('项目已有当前工作流，属于其他协调对话。本对话的状态列表不包含它；请在项目工作流面板核对，等待原流程结束，不要重复登记。');
      throw Error('项目已有当前工作流，请先完成或清除；仅整份阻塞且无待处理任务的计划可自动接替');
    }
    delete old.replacement;
    old.closure={state:'superseded',at:plan.createdAt,...(detached?{}:{successor:name,successorOwner:owner})};
    // Closing a detached plan never cancels an admitted action or claims it stopped.
    const uncertain=pending.filter(s=>!preparedOnly(latest(s))&&!latest(s).localReceipt).length;
    if (uncertain) old.closure.unconfirmedStops=uncertain;
    replaced.push({owner:row.owner,name:row.name,plan:old});
  }
  for (const row of replaced) {
    conn.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?')
      .run(JSON.stringify(row.plan),project,row.owner,row.name);
  }
  conn.prepare("INSERT INTO work VALUES(?,?,?,?)").run(...scope, JSON.stringify(plan));
  return snapshot(plan);
}

// On released hosts the managed installation lives in <profile>/extensions/<package>.
// Match the host's path-scoped identity so upgrading the host retains the same ledger.
export function directory(ctx) {
  if (ctx.services?.dataDirectory) return ctx.services.dataDirectory;
  const entry = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const extensions = path.dirname(path.dirname(entry));
  if (path.basename(extensions) !== "extensions")
    throw Error(
      "此宿主请通过插件菜单安装到当前配置目录，或升级至支持 plugin-data 的宿主",
    );
  const identity = createHash("sha256")
    .update(entry)
    .digest("hex")
    .slice(0, 24);
  return path.join(
    path.dirname(extensions),
    "hub-sessions",
    "plugin-data",
    identity,
  );
}
const latest = (step) => step.attempts.at(-1);
const decision = (step) => latest(step)?.review?.decision;
function waiting(plan, step) {
  return step.dependsOn.filter(
    (id) => decision(plan.steps.find((s) => s.id === id)) !== "accepted",
  );
}
// Never upgrade an old, material-only step to a tool-capable assignment.
export const retiredStep = step => step.mode !== undefined || step.autoReviewMaterial !== undefined || step.attempts?.at(-1)?.reviewOnly === true;
// Only an explicit member-scoped block leaves independent work open.
// This includes legacy ledgers, where a block had no scope.
export function planBlock(plan) {
  return plan.steps.find(s => decision(s) === 'blocked' && (s.executor || latest(s).review.block?.scope !== 'step'));
}
function assertOpen(plan) {
  const hold = planBlock(plan);
  if (hold) throw Error(`步骤 ${hold.id} 阻塞整份计划，先核实解除条件，不派发新任务`);
}
// A revision is a single-step continuation of the last *reviewed* receipt,
// not a fresh batch candidate. Local executions and blocks never auto-retry.
export function readySteps(plan) {
  if (planEndState(plan) || planBlock(plan)) return [];
  return plan.steps.filter(s => {
    if (retiredStep(s)) return false;
    const last = latest(s);
    return (!last || (!s.executor && last.taskId && last.review?.decision === 'revise')) && !waiting(plan, s).length;
  });
}
function retryFields(s) {
  return decision(s) === 'revise' && !s.executor ? {previousTaskId:latest(s).taskId} : {};
}
function blockFields(args, step) {
  // An exact replay of a historical decision need not invent new evidence.
  if (args.block === undefined) return {};
  const block = args.block;
  const scope = block?.scope === undefined ? 'plan' : block.scope;
  if (args.decision !== 'blocked' || !block || !['step','plan'].includes(scope) ||
      Object.keys(block).some(k => !['scope','resumeWhen'].includes(k)) || (step.executor && scope === 'step'))
    throw Error('block 只用于阻塞；仅成员步骤可声明局部阻塞，范围不明时应暂停整份计划');
  return {block:{scope, resumeWhen:text(block.resumeWhen, 240, 'block.resumeWhen')}};
}
function requireBlockCondition(review) {
  if (review.decision === 'blocked' && !review.block)
    throw Error('blocked 须在 reason 说明外部依赖并提供 block.resumeWhen 解除条件；原成员可补证或修复时请用 revise');
}
const dispatchLimit = 8000;
const handoffSummaryReserve = 128;
const artifactLine = ({ label, path }) => "产物引用（核对访问权限与当前版本）：" + JSON.stringify({ label, path });
function handoffArtifacts(plan, step, requested) {
  const available = new Map(step.dependsOn.map((dependency) => [
    dependency, latest(plan.steps.find((item) => item.id === dependency)).review.artifacts ?? [],
  ]));
  const selected = new Map(available);
  if (requested === undefined) return { available, selected };
  if (!Array.isArray(requested) || requested.length > available.size) throw Error("无效字段：artifactSelection");
  const sources = new Set();
  for (const row of requested) {
    const artifacts = available.get(row?.step);
    const ids = row?.artifactIndexes;
    if (!artifacts || sources.has(row.step) || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some((id) => !artifacts.some((artifact) => artifact.index === id)))
      throw Error("只能选择本步骤前置验收中已登记的产物编号");
    sources.add(row.step);
    selected.set(row.step, artifacts.filter((artifact) => ids.includes(artifact.index)));
  }
  return { available, selected };
}
function briefParts(work, plan, step, id, previousAttempt, selected) {
  const structured = isStructured(step.criteria);
  const previousReview = previousAttempt?.review;
  const criteria = Array.isArray(step.criteria)
    ? step.criteria.map((criterion, i) => {
      const label = structured
        ? "初始状态：" + JSON.stringify(criterion.initialState) + " · 操作：" + JSON.stringify(criterion.action) +
          " · 预期结果：" + JSON.stringify(criterion.expected)
        : criterion;
      return (i + 1) + ". " + label;
    }).join("\n")
    : step.criteria;
  const lines = [
    "[项目协作 " + work + "/" + step.id + " · " + id + "]",
    "目标：" + plan.goal,
    ...(plan.iteration ? [`轮次：${currentRound(plan)}（本轮证据须重新核对，不复用上一轮回执）`] : []),
    "交付：" + step.output,
    "验收：" + (structured ? "\n" : "") + criteria,
  ];
  if (previousReview) {
    lines.push("仅处理上一轮缺口：" + previousReview.reason);
    if (structured) {
      const checks = previousReview.checks ?? [];
      lines.push("上一轮任务：" + previousAttempt.taskId + " · 任务版本 " + previousReview.taskRevision);
      for (const { criterion, outcome, evidence } of checks)
        lines.push("上一轮核对 " + criterion + "（" + outcome + "）：" + JSON.stringify(evidence));
      const confirmed = new Set(checks.filter((item) => item.outcome === "met").map((item) => item.criterion));
      const remaining = step.criteria.map((_, i) => i + 1).filter((index) => !confirmed.has(index));
      if (remaining.length) lines.push("上一轮未通过或未验证的编号：" + remaining.join("、"));
      lines.push("返工沿用原条件及编号，仍提交各项结果。旧证据仅供参考，改动影响已核对项时须重验；需要核对原回复时，用 conversation_task 读取上一轮任务。");
    }
  }
  // Rework notes above describe evidence gaps; prose cannot change the wire contract.
  if (structured) {
    const settles = plan.spec.iteration?.reviewStep === step.id;
    const example = {checks:[{criterion:1,observation:'实际观察',outcome:'unverified',evidence:''}],
      ...(settles ? {roundResult:{outcome:'stalled'}} : {})};
    lines.push(`本步固定交付格式（返工不改变字段）：conversation_deliver.summary 为 JSON，顶层只含 ${reportFields(settles).join('、')}。结构示例，结果勿照抄：${JSON.stringify(example)}`,
      '按原编号逐项提交。符合预期用 met，不符合用 unmet，材料不足用 unverified（说明缺失，evidence 可留空）。较长证据放在 artifacts，summary 最多 2000 字符。');
    if (settles) lines.push(settlementRule, 'roundResult.outcome：目标已独立核验达标用 met；未达标但有新证据用 progress 并给稳定的 ASCII progressKey（不是轮号、时间或随机值）；无新进展用 stalled。格式有误须在当前任务内修正后再结束，不另派任务。');
  }
  const summaries = [];
  let artifactChars = 0;
  for (const dependency of step.dependsOn) {
    const attempt = latest(plan.steps.find((item) => item.id === dependency));
    const review = attempt?.review;
    lines.push("已验收输入：" + dependency);
    if (attempt.taskId) lines.push("来源任务：" + attempt.taskId +
      (review.taskRevision === undefined ? "" : " · 任务版本 " + review.taskRevision));
    for (const artifact of selected.get(dependency)) {
      const line = artifactLine(artifact);
      lines.push(line);
      artifactChars += line.length + 1;
    }
    const exceptions = (review.unresolved ?? []).filter((item) => item.disposition === "accepted_exception")
      .map(({ issue, reason }) => JSON.stringify({ issue, reason }));
    if (exceptions.length) lines.push("已接受的例外：" + exceptions.join("；"));
    summaries.push({ dependency, reason: review.reason });
  }
  return { base: lines.join("\n"), summaries, artifactChars };
}
function formatBrief({ base, summaries }) {
  if (!summaries.length) return base;
  const conclusions = summaries.map(({ dependency, reason }) => ({
    prefix: dependency + " 验收结论：",
    reason,
  }));
  const remaining = dispatchLimit - base.length;
  const full = conclusions.map(({ prefix, reason }) => "\n" + prefix + reason).join("");
  if (full.length <= remaining) return base + full;
  const space = Math.floor(remaining / conclusions.length);
  return base + conclusions.map(({ prefix, reason }) => {
    const available = space - prefix.length - 1;
    if (available < 2) return "";
    const excerpt = reason.length <= available ? reason : reason.slice(0, available - 1).toWellFormed() + "…";
    return "\n" + prefix + excerpt;
  }).join("");
}
function indexed(items, size, indexOf, label) {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.length > size) throw Error("无效字段：" + label);
  const indexes = new Set();
  for (const item of items) {
    const index = indexOf(item);
    if (!Number.isInteger(index) || index < 1 || index > size || indexes.has(index))
      throw Error("无效或重复的编号：" + label);
    indexes.add(index);
  }
  return [...items].sort((a, b) => indexOf(a) - indexOf(b));
}
function structuredDelivery(delivery, size, closesRound = false) {
  const checks = Array.from({ length: size }, (_, i) => ({
    criterion: i + 1, outcome: "unverified", observation: "", evidence: "",
  }));
  if (!delivery) return { state: "missing", checks };
  let report;
  const invalid = issue => ({state:'invalid',checks,issue});
  // The delivery schema counts code points, not UTF-16 units. A field
  // decoded from the JSON cannot be longer than the enclosing summary.
  const summary = delivery.summary;
  try {
    const raw = text(summary, 4000, 'summary');
    if (summary.length > 2000 && [...summary].length > 2000) throw Error('summary');
    report = JSON.parse(raw);
  } catch { return invalid('summary 必须是 2000 字符以内的单个 JSON 对象'); }
  const fields = reportFields(closesRound);
  if (!report || !Array.isArray(report.checks)) return invalid('缺少 checks 数组');
  if (Object.keys(report).some(k => !fields.includes(k))) return invalid(`顶层字段只允许 ${fields.join('、')}`);
  try {
    const submitted = indexed(report.checks, size, (item) => item?.criterion, "summary.checks").map((item) => {
      if (Object.keys(item).some((name) => !["criterion", "observation", "outcome", "evidence"].includes(name)) ||
        !checkOutcomes.includes(item.outcome)) throw Error('checks 项须按原编号提交 criterion、observation、outcome、evidence');
      return {
        criterion: item.criterion,
        outcome: item.outcome,
        observation: text(item.observation, summary.length, "observation"),
        evidence: item.outcome === "unverified" && item.evidence === "" ? "" : text(item.evidence, summary.length, "evidence"),
      };
    });
    for (const item of submitted) checks[item.criterion - 1] = item;
    // Keep actual check observations even when the separate settlement field
    // is malformed; none of these facts alone can advance the round.
    if (closesRound && !Object.hasOwn(report, 'roundResult')) return invalid('本步结算必须同时提交 checks 和 roundResult，缺少 roundResult');
    const roundResult = closesRound ? parseRoundResult(report.roundResult) : undefined;
    return { state: submitted.length === size ? "complete" : "incomplete", checks, ...(roundResult ? { roundResult } : {}) };
  } catch (error) {
    return invalid(error instanceof Error ? error.message : '检查项格式无效');
  }
}
function localReports(step, result, count = step.executor.parallel ?? 1) {
  const summaries = count === 1 ? [result] : result;
  if (!Array.isArray(summaries) || summaries.length !== count)
    throw Error('本地结构化报告数量与 parallel 不符');
  return Array.from(summaries, summary => structuredDelivery({summary}, step.criteria.length, true));
}
// Project only the latest raw receipt. Never change a vote or infer intent from prose.
function localReviewIssues(step, attempt) {
  const extra = attempt.supplement;
  let slots = extra?.evidenceSlots;
  if (extra && !slots && !extra.reviewSlots) {
    // Older single-gap receipts only reference the original attempt.
    try {
      const {gaps} = evidenceGaps(step, step.attempts.find(a => a.id === extra.attempt));
      if (gaps.length === 1) slots = [gaps[0].slot];
    } catch { /* Do not block inspection of an inconsistent ledger. */ }
    if (!slots) return [{state:'unknown_slot'}];
  }
  const count = slots?.length ?? step.executor.parallel ?? 1;
  const raw = attempt.localReceipt.result;
  if (count > 1 && (!Array.isArray(raw) || raw.length !== count))
    return [{state:'count_mismatch', expected:count}];
  return localReports(step, raw, count).flatMap((report, i) => {
    const slot = slots?.[i] ?? i + 1;
    if (report.state !== 'complete') return [{slot, state:report.state}];
    return report.checks.filter(c => c.outcome !== 'met').map(({criterion, outcome}) =>
      ({slot, criterion, outcome, roundOutcome:report.roundResult.outcome}));
  });
}
// An empty, failed single review has no vote to replace. Never re-sample
// an invalid, negative or unverified report as a technical failure.
export function failedSingleReview(step, source) {
  const r=source?.localReceipt, d=r?.diagnostic;
  return step.executor?.kind==='subagent' && step.executor.agent==='reviewer' && (step.executor.parallel??1)===1 &&
    isStructured(step.criteria) && !source?.supplement && !source?.recoveryOf && r?.state==='failed' &&
    !Object.hasOwn(r,'partial') && !Object.hasOwn(r,'result') && !r.corrections?.[0]?.length && d?.code==='subagent_failed' &&
    d.failed?.length===1 && d.failed[0]===1 && (!d.causes || ['iteration_limit','output_limit','provider_unavailable','transport_error','timeout','execution_error'].includes(d.causes[0]));
}
function recoverable(step, source) {
  return failedSingleReview(step,source) && /^[0-9a-f]{64}$/.test(source.localReceipt.binding??'') &&
    ['iteration_limit','output_limit','transport_error','provider_unavailable'].includes(source.localReceipt.diagnostic.causes?.[0]);
}
// Derive the current phase from immutable receipts. Never use a view field as
// an execution grant, or treat registration of a path as verified evidence.
export function reviewProgress(step, active=true) {
  const a=latest(step), r=a?.localReceipt;
  const checkpoints=a?.supplement?.inputs ?? a?.recheck?.inputs ?? step.checkpoints;
  if (!checkpoints?.length) return {};
  const pending = active && a?.recoverOnce && !a.recoveryStopped && !a.review && step.attempts.length===1 && recoverable(step,a);
  const state = !a ? 'ready' : a.review?.decision ?? (activeLocal.has(a.id) ?
    (a.recoveryOf || pending ? 'recovering' : 'running') :
    !r ? 'receipt_unknown' : pending ? 'recovery_pending' : r.state==='completed' ? 'review' : r.state);
  const usage={requests:0,input:0,output:0};
  for (const attempt of step.attempts) for (const k of Object.keys(usage)) {
    const value=attempt.localReceipt?.usage?.[k];
    if (Number.isSafeInteger(value) && value>=0) usage[k]+=value;
  }
  let evidenceNeeded;
  if (active && a?.recheck && r?.binding && step.attempts.length<maxAttemptsPerRound && checkpoints.length<8 &&
      ['blocked','revise'].includes(state)) {
    try {
      const {gaps}=evidenceGaps(step,a);
      evidenceNeeded={attempt:a.id,gaps,availableFiles:8-checkpoints.length,requiresApproval:true};
    } catch { /* Not a complete, supplementable set of reports. */ }
  }
  return {checkpoints, execution:{state, inputsVerifiedAtRun:!!r?.binding, attempts:step.attempts.length,
    ...(evidenceNeeded?{evidenceNeeded}:{}),
    ...(a?.recheck?{recheckOf:a.recheck.attempt}:{}),
    ...(usage.requests?{usage}:{}), ...(state==='recovery_pending'?{resumeAttempt:a.id}:{}),
    remaining:maxAttemptsPerRound-step.attempts.length, recoveries:new Set(step.attempts.map(a=>a.recoveryOf).filter(Boolean)).size,
    ...(r?.diagnostic?{diagnostic:r.diagnostic}:{}), ...(r?.reason?{reason:r.reason}:{})}};
}
function checkpointRef(args) {
  const file=text(args.path,240,'path');
  if (file!==args.path || /[\\:\x00-\x1f\x7f]/u.test(file) || file.split('/').some(s=>!s||s==='.'||s==='..'||s.toLowerCase()==='.git') ||
      typeof args.sha256!=='string' || !/^[0-9a-f]{64}$/u.test(args.sha256)) throw Error('请提供项目相对路径和 SHA-256');
  return {stage:key(args.stage),path:file,sha256:args.sha256};
}
// A negative vote is not an evidence gap. A new version requires a new,
// independently approved set of reports. Never mix votes across versions.
function revisionRequest(step, source, request) {
  if (!request || !source || request.attempt!==source.id || source.supplement || retiredStep(step) ||
      Object.keys(request).some(k=>!['attempt','resolution','inputs'].includes(k)) ||
      !['blocked','revise'].includes(source.review?.decision) || source.localReceipt?.state!=='completed' ||
      step.executor.agent!=='reviewer' || !isStructured(step.criteria))
    throw Error('复验须指定最近已判定阻塞或返工的独审尝试');
  const reports=localReports(step,source.localReceipt.result);
  // A mixed rejection is never supplemented in place. A fresh version must
  // independently resolve both the failures and the original evidence gaps.
  if (reports.some(r=>r.state!=='complete') || !reports.some(r=>r.checks.some(c=>c.outcome==='unmet')))
    throw Error('复验要求原报告完整且有未通过项');
  if (!Array.isArray(request.inputs) || !request.inputs.length || request.inputs.length>8)
    throw Error('复验须提供 1–8 份固定输入');
  const inputs=Array.from(request.inputs, item=>{
    if (!item || Object.keys(item).some(k=>!['stage','path','sha256'].includes(k))) throw Error('无效复验输入');
    return checkpointRef(item);
  });
  const byStage=new Map(inputs.map(x=>[x.stage,x]));
  if (byStage.size!==inputs.length || new Set(inputs.map(x=>x.path)).size!==inputs.length)
    throw Error('复验输入名称和路径不得重复');
  const prior=source.recheck?.inputs ?? step.checkpoints;
  if (prior?.length && (inputs.length!==prior.length || prior.some(x=>byStage.get(x.stage)?.path!==x.path)))
    throw Error('复验不能删减或更换原检查点路径');
  if (!step.checkpoints?.length) {
    // Legacy unpinned work needs an explicit before/after comparison. The
    // reviewer, not the hash check, must attest the provenance of the old file.
    const before=byStage.get('before'), after=byStage.get('after');
    if (!before || !after || before.sha256===after.sha256 ||
        (prior?.length && (prior.find(x=>x.stage==='before')?.sha256!==before.sha256 ||
          prior.find(x=>x.stage==='after')?.sha256===after.sha256)))
      throw Error('未固定原输入，复验须提供不同的 before 原件与 after 修正版');
  }
  for (const old of [step.checkpoints,...step.attempts.map(a=>a.recheck?.inputs)]) {
    if (old?.length && old.every(x=>byStage.get(x.stage)?.sha256===x.sha256))
      throw Error('复验输入版本未变或已审过');
  }
  return {attempt:source.id,resolution:text(request.resolution,240,'recheck.resolution'),inputs};
}
// Select only evidence gaps from immutable original reports, in slot order.
// Successful slots and original settlement votes are never replayed or replaced.
function evidenceGaps(step, source) {
  if (!source || source.supplement || !['revise','blocked'].includes(source.review?.decision) ||
      source.localReceipt?.state !== 'completed' || !isStructured(step.criteria) ||
      step.executor.kind !== 'subagent' || step.executor.agent !== 'reviewer')
    throw Error('补证仅适用于已判定返工或阻塞的本地结构化复核');
  const reports = localReports(step, source.localReceipt.result);
  if (reports.some(r => r.state !== 'complete' || r.checks.some(c => c.outcome === 'unmet')))
    throw Error('补证要求原报告完整且无未通过项');
  const gaps = reports.flatMap((report,i) => {
    const missing = report.checks.filter(c=>c.outcome==='unverified').map(c=>c.criterion);
    return missing.length ? [{slot:i+1, missing}] : [];
  });
  if (!gaps.length || (reports.length > 1 && gaps.length === reports.length))
    throw Error('须有缺证项且不能用补证重跑整个并行批次');
  return {reports,gaps};
}
// A failed batch is never a completed result. Retain only whole read-only
// reports with explicit nulls exactly matching the host's failed positions.
function partialReports(executor, receipt) {
  const {partial,diagnostic,state}=receipt ?? {};
  const count=executor.parallel ?? 1;
  if (executor.agent !== 'reviewer' || state !== 'failed' || diagnostic?.code !== 'subagent_failed' ||
      !Array.isArray(partial) || partial.length !== count || diagnostic.failed.length >= count ||
      !Array.from(partial).every((r,i)=>diagnostic.failed.includes(i+1) ? r===null : typeof r==='string' && r.trim())) return;
  return partial;
}
// A supplement reports failures in its own compact numbering. Rebuild the
// original slots from immutable receipts, including those saved by older hosts.
function retainedVotes(step, executor, source) {
  const prior=source?.supplement;
  if (prior && !prior.reviewSlots) return;
  const original=prior ? step.attempts.find(a=>a.id===prior.attempt) : source;
  if (!original || original.supplement) return;
  const votes=partialReports(executor,original.localReceipt);
  if (!votes) return;
  const slots=original.localReceipt.diagnostic.failed;
  if (prior && (JSON.stringify(prior.reviewSlots)!==JSON.stringify(slots) ||
      !['revise','blocked'].includes(original.review?.decision))) return;
  const receipt=source.localReceipt;
  const diagnostic=localDiagnostic(receipt?.diagnostic,{...executor,parallel:slots.length});
  if (prior && (receipt?.state!=='failed' || diagnostic?.code!=='subagent_failed')) return;
  if (!['revise','blocked'].includes(source.review?.decision)) throw Error('补证须先核对原始失败回执并登记返工或阻塞');
  for (const r of new Set([original.localReceipt,receipt])) {
    if (r.diagnostic.causes?.includes('invalid_report') || r.diagnostic.failed.some(n=>r.corrections?.[n-1]?.length))
      throw Error('失败分区含拒收报告，不能通过补审重投');
  }
  if (!prior) return votes;
  if (!diagnostic.causes?.every(c=>['iteration_limit','output_limit','provider_unavailable','transport_error','timeout','execution_error'].includes(c))) return;
  if (diagnostic.failed.length===slots.length && !Object.hasOwn(receipt,'partial')) return votes;
  const extra=partialReports({...executor,parallel:slots.length},receipt);
  if (!extra) return;
  let i=0;
  return votes.map(v=>v ?? extra[i++]);
}
function revisionScope(step, request) {
  const source=step.attempts.find(a=>a.id===request.attempt);
  const prior=source.recheck?.inputs ?? step.checkpoints;
  const required=step.checkpoints?.length ? request.inputs.filter(x=>!prior.some(old=>old.stage===x.stage && old.sha256===x.sha256)).map(x=>x.stage) : ['before','after'];
  return {failed:localReviewIssues(step,source).map(c=>`${c.slot}:${c.criterion}`),required,resolution:request.resolution};
}
// Extend, never replace, a frozen view. Only complete gap reports qualify.
function extendEvidence(step, source, supplement, additions, gaps) {
  const base=source.recheck?.inputs ?? step.checkpoints;
  if (!base?.length || !source.localReceipt.binding || !Array.isArray(additions) || !additions.length || base.length+additions.length>8)
    throw Error('补证须保留已核实的固定输入并追加新材料，合计最多8份');
  const added=additions.map(x=>{
    if (!x || Object.keys(x).some(k=>!['stage','path','sha256'].includes(k))) throw Error('补证输入无效');
    return checkpointRef(x);
  });
  const inputs=[...base,...added];
  if (['stage','path','sha256'].some(k=>added.some((x,i)=>inputs.slice(0,base.length+i).some(y=>y[k]===x[k]))))
    throw Error('补证不能覆盖原输入或重复已有内容');
  supplement.inputs=inputs;
  const prior=source.recheck && revisionScope(step,source.recheck);
  const required=[...(prior?.required??[]),...added.map(x=>x.stage)];
  return {evidenceOf:{binding:source.localReceipt.binding,inputCount:base.length,revision:prior},
    revision:{failed:gaps.flatMap(g=>g.missing.map(n=>`${g.slot}:${n}`)),required,resolution:supplement.resolution}};
}
function settlementReports(step, result) {
  const extra=latest(step).supplement;
  if (!extra || extra.reviewSlots) return localReports(step,result);
  const {reports,gaps}=evidenceGaps(step,step.attempts.find(a=>a.id===extra.attempt));
  // Legacy single-gap receipts did not store slot numbers.
  if ((extra.evidenceSlots || gaps.length!==1) &&
      JSON.stringify(extra.evidenceSlots)!==JSON.stringify(gaps.map(g=>g.slot)))
    throw Error('补证编号与原报告不符');
  const follow=localReports(step,result,gaps.length);
  for (const [i,{slot,missing}] of gaps.entries()) {
    const added=follow[i];
    if (added.state!=='complete' || added.checks.some(c=>c.outcome!=='met'))
      throw Error(`原分区 ${slot} 的独立补证报告仍有未通过或未验证的条件`);
    // Only amend the parsed view. Both votes and both raw receipts survive.
    for (const n of missing) reports[slot-1].checks[n-1]=added.checks[n-1];
  }
  return reports.concat(follow);
}
function reviewEvidence(step, args, host, roundResult) {
  const accepted = args.decision === "accepted";
  const delivery = host.result?.delivery;
  if (host.status.deliverySubmitted && !delivery) throw Error("交付详情暂不可用，请重新核对任务");
  const criteria = Array.isArray(step.criteria) ? step.criteria : [step.criteria];
  const issues = delivery?.unresolved ?? [];
  const artifacts = delivery?.artifacts ?? [];
  const checks = indexed(args.checks, criteria.length, (item) => item?.criterion, "checks").map((item) => {
    if (!checkOutcomes.includes(item.outcome)) throw Error("无效的条件核对结果");
    return { criterion: item.criterion, outcome: item.outcome, evidence: text(item.evidence, 420, "evidence") };
  });
  if (accepted && (Array.isArray(step.criteria) || checks.length) &&
    (checks.length !== criteria.length || checks.some((item) => item.outcome !== "met")))
    throw Error("通过前必须逐项满足验收条件并记录证据");
  if (accepted && isStructured(step.criteria)) {
    const reports = step.executor ? settlementReports(step, host.localReceipt?.result)
      : [structuredDelivery(delivery, criteria.length, !!roundResult)];
    for (const [i, report] of reports.entries()) {
      if (report.state !== 'complete' || report.checks.some(item => item.outcome !== 'met'))
        throw Error((step.executor ? `本地报告 ${i+1}：` : '') + '结构化交付仍有未通过或未验证的条件：' + (report.issue ?? '请核对实际观察和证据'));
    }
    // Members still require exact agreement. A local consensus can be stopped
    // conservatively, but neither a majority nor an invented key proves progress.
    if (step.executor) {
      if ((latest(step).recheck || latest(step).supplement?.inputs) && (roundResult.outcome==='met' || !host.localReceipt?.binding))
        throw Error('复验须有固定输入回执，返工轮不能结算为 met');
      if (roundResult.outcome === 'met' && reports.some(r => r.roundResult.outcome !== 'met'))
        throw Error('仅所有本地报告均为 met 才能结算达标');
      if (roundResult.outcome === 'progress' && !reports.some(r => r.roundResult.progressKey === roundResult.progressKey))
        throw Error('progressKey 必须与至少一份本地进展报告一致');
    } else if (roundResult && JSON.stringify(reports[0].roundResult) !== JSON.stringify(roundResult))
      throw Error('轮次结论与已核对交付不一致；请复核证据，不能以模型自报替代');
  }
  const unresolved = indexed(args.unresolved, issues.length, (item) => item?.item, "unresolved").map((item) => {
    if (!["resolved", "accepted_exception", "blocking"].includes(item.disposition)) throw Error("无效的未决事项处理决定");
    return { item: item.item, issue: issues[item.item - 1], disposition: item.disposition, reason: text(item.reason, 420, "reason") };
  });
  if (accepted && (unresolved.length !== issues.length || unresolved.some((item) => item.disposition === "blocking")))
    throw Error("通过前必须逐项处理未决事项；仍阻塞的事项不能通过");
  const selected = indexed(args.artifactIndexes, artifacts.length, (index) => index, "artifactIndexes")
    .map((index) => ({ index, label: artifacts[index - 1].label, path: artifacts[index - 1].path }));
  if (selected.length && !accepted) throw Error("只有通过的交付可以向下游传递产物");
  return {
    ...(Number.isSafeInteger(host.status.revision) ? { taskRevision: host.status.revision } : {}),
    ...(checks.length ? { checks } : {}),
    ...(unresolved.length ? { unresolved } : {}),
    ...(selected.length ? { artifacts: selected } : {}),
  };
}
// Only host checks completed before the approval boundary can leave the
// execution budget untouched. Never reclassify historical not_started receipts.
const readinessReasons = new Map(Object.entries({
  project_unavailable:'当前项目、协调会话或根目录无法确认。',
  model_unavailable:'当前提供商未提供指定模型。', fast_unavailable:'所选模型的 Fast 不可用。',
  thinking_unavailable:'所选模型不支持指定思考强度。', reader_unavailable:'缺少可信只读工具。',
  identity_unavailable:'当前托管代理、配置档或登录账号无法核实。',
  binding_changed:'原审查绑定不一致，请核对项目、会话、模型、账号、上游和固定材料；旧版临时代理绑定不能跨重启复用。',
}));
const earlyLocalReasons = new Map([...readinessReasons,...Object.entries({
  unavailable:'当前宿主的 Python 执行器不可用。', cancelled:'启动前已取消。', denied:'未批准本次执行。',
  timed_out:'启动前等待超时。', preflight:'启动前校验未通过。', failed:'请检查项目目录、脚本、角色及运行环境。',
  project_root:'请在项目根目录的协调对话中执行。', input_changed:'检查点文件不可用或摘要不符，核对输入版本后再决定。',
  model_changed:'审批后模型配置发生变化。', admission_unavailable:'已进入审批流程，但模型请求未获运行名额。',
})]);
function localDiagnostic(value, executor) {
  if (executor.kind === 'subagent') {
    if (['result_too_large','input_changed','model_changed'].includes(value?.code)) return {code:value.code};
    const failed = value?.failed, count = executor.parallel ?? 1;
    if (value?.code === 'subagent_failed' && Array.isArray(failed) && failed.length && failed.length <= count &&
        failed.every((n,i) => Number.isInteger(n) && n > (failed[i-1] ?? 0) && n <= count))
      return {code:value.code, failed, ...(Array.isArray(value.causes) && value.causes.length===failed.length &&
        Array.from(value.causes).every(c=>['iteration_limit','output_limit','invalid_report','timeout','execution_error','provider_unavailable','transport_error','budget_limit'].includes(c))
        ? {causes:value.causes} : {})};
    return;
  }
  if (value?.code === 'missing_main') return {code:value.code};
  if (value?.code === 'syntax_error') return {code:value.code,
    ...(Number.isInteger(value.line) && value.line >= 1 && value.line <= 65537 ? {line:value.line} : {})};
}
const localSnapshotState = attempt => !attempt.localReceipt ? 'local_unconfirmed' :
  attempt.localReceipt.state === 'completed' ? 'awaiting_review' : `local_${attempt.localReceipt.state}`;
function reviewTiming(attempt, hostTiming) {
  const timing = { ...hostTiming };
  if (Number.isFinite(attempt?.reviewedAt)) {
    timing.reviewedAt = attempt.reviewedAt;
    const readyAt = timing.finishedAt ?? timing.returnedAt;
    if (Number.isFinite(readyAt) && timing.reviewedAt >= readyAt) timing.reviewWaitMs = timing.reviewedAt - readyAt;
  }
  return Object.keys(timing).length ? timing : undefined;
}
function stepTiming(plan, step, attempt, hostTiming) {
  const timing = reviewTiming(attempt, hostTiming) ?? {};
  if (Number.isFinite(attempt?.dispatchRequestedAt)) timing.dispatchRequestedAt = attempt.dispatchRequestedAt;
  const parents = step.dependsOn.map(id => plan.steps.find(s=>s.id===id)?.attempts.at(-1));
  const previous = attempt && step.attempts.at(-2);
  const openedAt = plan.iteration?.round > 1 ? plan.iteration.openedAt : plan.createdAt;
  const boundaries = [...parents.map(a=>a?.reviewedAt), ...(previous ? [previous.reviewedAt] : [])];
  if (parents.every(a=>a?.review?.decision==='accepted') && boundaries.every(Number.isFinite) &&
      (boundaries.length || Number.isFinite(openedAt))) {
    timing.readyAt = Math.max(...boundaries, ...(Number.isFinite(openedAt) ? [openedAt] : []));
    const dispatchedAt = timing.createdAt ?? timing.requestedAt;
    if (Number.isFinite(dispatchedAt) && dispatchedAt >= timing.readyAt) timing.readyToDispatchMs = dispatchedAt - timing.readyAt;
  }
  if (Number.isFinite(timing.createdAt) && Number.isFinite(timing.dispatchRequestedAt) && timing.createdAt >= timing.dispatchRequestedAt)
    timing.admissionMs = timing.createdAt - timing.dispatchRequestedAt;
  return Object.keys(timing).length ? timing : undefined;
}
// Return the decision and current ready frontier, not the plan or evidence
// again. Keep full details in status (including when an exact review is retried).
function reviewResult(plan, step, attempt, args) {
  if (args.detail === true) return snapshot(plan);
  const policy = plan.iteration, terminal = planEndState(plan);
  const ready = readySteps(plan);
  return {
    step, attempt: attempt.id, decision: attempt.review.decision,
    ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
    ...(policy ? { reviewedRound: args.round, round: policy.round, iterationState: terminal ?? 'active', streak: iterationStreak(plan) } : {}),
    ...(terminal === 'limited' ? {limit:iterationLimit(plan),settledRounds:policy.history.length} : {}),
    completed: policy ? terminal === 'completed' : plan.steps.every(s => decision(s) === 'accepted'),
    ...(attempt.review.block ? {block:attempt.review.block} : {}),
    ready: ready.map(s => ({step:s.id, ...retryFields(s), ...(s.executor ? {executor:s.executor.kind} : {})})),
  };
}
// Only compact attempts with an explicit preparation marker are known unsent.
// Legacy briefs can be handed to conversation_send outside this activation.
const preparedOnly = a => a?.compact === true && a.dispatchPhase === 'prepared' && !a.taskId;
const pendingState = a => preparedOnly(a) ? 'prepared' : 'receipt_pending';
const preparedResult = a => ({state:'prepared', attempt:a.id,
  note:'简报已备妥，尚未派发。确认授权后用 project_work_dispatch 指定原 attempt；不会自动发送。'});
function snapshot(plan) {
  const iteration = iterationView(plan);
  const attemptLimited = iteration?.limit?.kind === 'attempts';
  const hold = planBlock(plan);
  return {
    goal: plan.goal,
    ...(iteration ? { iteration } : {}),
    ...(planClosure(plan) ? { closure:plan.closure } : {}),
    steps: plan.steps.map((step) => {
      const attempt = latest(step),
        needs = waiting(plan, step);
      return {
        id: step.id,
        ...(step.executor ? { executor: step.executor.kind } : { member: step.member }),
        output: step.output,
        criteria: step.criteria,
        dependsOn: step.dependsOn,
        ...reviewProgress(step, iteration?.state==='active'),
        ...(step.preflight ? {preflight:step.preflight} : {}),
        state:
          decision(step) ??
          (retiredStep(step) ? 'unavailable' : step.executor && attempt ? localSnapshotState(attempt) : attempt?.taskId
            ? "dispatched"
            : attempt
              ? pendingState(attempt)
              : planClosure(plan) ? 'stopped' : needs.length ? 'waiting' : attemptLimited ? 'limited' : hold ? 'paused' : 'ready'),
        ...(needs.length ? { waitingFor: needs } : {}),
        ...(attempt
          ? {
              attempt: attempt.id,
              taskId: attempt.taskId,
              review: attempt.review && { decision: attempt.review.decision, reason: attempt.review.reason, block:attempt.review.block },
            }
          : {}),
      };
    }),
  };
}
export function canDispatchBrief(ctx) {
  const handlers = ctx.list?.() ?? [];
  return handlers.includes("ashub:collaboration:dispatch-receipt") &&
    handlers.includes("tool:execute") && handlers.includes("tool:conversation_send") &&
    typeof ctx.agent?.getTools === "function";
}

// Activations sharing the ledger must agree on which attempts are still in flight.
// Attempts use random UUIDs, so independent projects/ledgers cannot conflict.
const activeLocal = new Map();
export const isWorkLocalRunning = id => activeLocal.has(id);
export function stopWorkLocal(id) {
  const controller=activeLocal.get(id);
  if(!controller)return false;
  controller.abort();return true;
}
const activeDispatches = new Map(), unguardedDispatches = new Map();
export const isWorkDispatching = id => activeDispatches.has(id);
export const isUnguardedWorkDispatching = id => unguardedDispatches.has(id);
function beginWorkDispatch(id, unguarded = false) {
  const maps = unguarded ? [activeDispatches, unguardedDispatches] : [activeDispatches];
  for (const map of maps) map.set(id, (map.get(id) ?? 0) + 1);
  return () => {
    for (const map of maps) {
      const remaining = map.get(id) - 1;
      if (remaining) map.set(id, remaining);
      else map.delete(id);
    }
  };
}

// Call within the work ledger transaction. A host task may belong to only one
// attempt, even if the session tool and the background reconciler see it together.
export function recordDispatchTask(conn, attempt, taskId) {
  if (attempt.taskId && attempt.taskId !== taskId) return false;
  const prior = conn.prepare('SELECT attempt FROM receipts WHERE id=?').get(taskId);
  if (prior && prior.attempt !== attempt.id) return false;
  conn.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)').run(taskId, attempt.id);
  attempt.taskId = taskId;
  delete attempt.message;
  delete attempt.dispatchPhase;
  return true;
}

export function verifiedDispatchTask(step, attempt, receipt, expectedTaskId) {
  if (!attempt.message || !receipt || receipt.recipientId !== step.member ||
      (expectedTaskId !== undefined && receipt.taskId !== expectedTaskId) || receipt.requestKey !== attempt.requestKey ||
      receipt.messageDigest !== createHash('sha256').update(attempt.message).digest('hex')) return null;
  const id = receipt.taskId;
  return typeof id === 'string' && id.length <= 160 && id.length > 0 && id.trim() === id && !id.includes('\0') ? id : null;
}

export function workflow(ctx, { sendHookInstalled = false } = {}) {
  const lifetime = new AbortController();
  const handlers = ctx.list?.() ?? [];
  const canVerifyDispatch = handlers.includes("ashub:collaboration:dispatch-receipt");
  const canGuardDispatch = handlers.includes('ashub:work:guard-dispatch') && canDispatchBrief(ctx);
  const canRunLocal = handlers.includes('ashub:work:run-local');
  const allowPacket = handlers.includes('ashub:work:python-packet');
  const supportsLocal = async kind => canRunLocal && (kind === 'subagent' ||
    (kind === 'python' && handlers.includes('ashub:work:python-local') && await ctx.call('ashub:work:python-local') === true));
  let db,
    closed = false;
  function storage() {
    if (closed) throw Error("插件已停用");
    if (db) return db;
    const dir = directory(ctx);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const opened = new DatabaseSync(path.join(dir, "work.sqlite"));
    try {
      opened.exec('PRAGMA busy_timeout=3000');
      ensurePlanTables(opened);
      opened.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, attempt TEXT NOT NULL)');
      db = opened;
    } catch (e) {
      opened.close();
      throw e;
    }
    return db;
  }
  ctx.onDispose?.(() => {
    closed = true;
    lifetime.abort();
    db?.close();
    db = undefined;
  });
  function transaction(fn) {
    const conn = storage();
    conn.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(conn);
      conn.exec("COMMIT");
      return result;
    } catch (e) {
      conn.exec("ROLLBACK");
      throw e;
    }
  }
  const ledgerAbsent = () => !db && !fs.statSync(path.join(directory(ctx),'work.sqlite'),{throwIfNoEntry:false});
  function missingWork(c, noLedger = false) {
    const why = noLedger ? '当前配置没有工作流账本，请核对配置及插件安装位置' :
      '当前项目和协调对话中未找到该编号，请核对原协调对话、工作编号及是否已删除';
    return Error(`工作不存在：${why}（project=${c.project}，owner=${c.owner}）。可用 project_work_status 分查当前与 list:ended；不要据此新建计划或重派。`);
  }
  function load(conn, scope) {
    const row = conn
      .prepare("SELECT data FROM work WHERE project=? AND owner=? AND name=?")
      .get(...scope);
    return row && JSON.parse(row.data);
  }
  class PlanChanged extends Error {
    constructor() { super('计划已变化，请重新查看当前记录'); }
  }
  function assertPlanGeneration(plan, generation) {
    // Legacy plans have no generation. A newly registered plan always does,
    // even when its name, steps and text match the deleted plan exactly.
    if (!plan || plan.generation !== generation) throw new PlanChanged();
  }
  function save(conn, scope, plan) {
    if (plan.iteration) plan.iteration.streak = iterationStreak(plan);
    conn
      .prepare(
        "INSERT INTO work VALUES(?,?,?,?) ON CONFLICT(project,owner,name) DO UPDATE SET data=excluded.data",
      )
      .run(...scope, JSON.stringify(plan));
  }
  // Commit the decision, index and any round rollover in the same transaction.
  function commitReview(conn, scope, plan, step, attempt, review, args, delivery) {
    if (attempt.review) {
      if (JSON.stringify(attempt.review) !== JSON.stringify(review)) throw Error('本轮验收已登记，请勿覆盖');
      return reviewResult(plan, step.id, attempt, args);
    }
    if (planClosure(plan)) throw Error('本工作流已停止或被接替，不再登记新验收');
    requireBlockCondition(review);
    attempt.review = review;
    attempt.reviewedAt = Date.now();
    if (!step.executor && plan.iteration && review.decision === 'accepted' && isStructured(step.criteria))
      attempt.memberReport = structuredDelivery(delivery, step.criteria.length, !!review.roundResult);
    indexAcceptedReview(conn, scope, step.id, attempt, currentRound(plan));
    const closed = settleRound(plan, review, attempt);
    if (closed) conn.prepare('INSERT INTO work_rounds VALUES(?,?,?,?,?)').run(...scope,closed.round,JSON.stringify(closed.steps));
    save(conn, scope, plan);
    return reviewResult(plan, step.id, attempt, args);
  }
  function getStep(plan, id) {
    const s = plan?.steps.find((s) => s.id === id);
    if (!s) throw Error("工作或步骤不存在");
    return s;
  }
  function attach(scope, stepId, attemptId, taskId) {
    return transaction((conn) => {
      const plan = load(conn, scope),
        attempt = latest(getStep(plan, stepId));
      if (!attempt || attempt.id !== attemptId || (attempt.taskId && attempt.taskId !== taskId))
        throw Error("派发尝试已变化，请查看当前记录");
      if (!recordDispatchTask(conn, attempt, taskId)) throw Error("回执已绑定其他步骤");
      save(conn, scope, plan);
      return { taskId };
    });
  }
  function markDispatchStarted(scope, stepId, attemptId) {
    transaction((conn) => {
      const plan = load(conn, scope), attempt = latest(getStep(plan, stepId));
      if (attempt?.id === attemptId && !attempt.taskId && attempt.dispatchPhase !== 'started') {
        attempt.dispatchPhase = 'started';
        attempt.dispatchRequestedAt = Date.now();
        save(conn, scope, plan);
      }
    });
  }
  // Observe only exact briefs issued by this coordinator activation, including recipient.
  const briefs = new Map(),
    calls = new Map();
  const clearCalls = () => { for (const { finish } of calls.values()) finish(); calls.clear(); };
  ctx.onDispose?.(clearCalls);
  ctx.bus.on('agent:processing-done', clearCalls);
  const briefKey = (requestKey, message) => requestKey ? `key:${requestKey}` : `message:${message}`;
  const issuedBrief = args => {
    const issued=briefs.get(briefKey(args?.requestKey,args?.message));
    return issued&&args.id===issued.member&&args.requestKey===issued.requestKey&&args.message===issued.message ? issued : undefined;
  };
  function liveBrief(issued) {
    try {
      const plan=load(storage(),issued.scope), step=plan?.steps.find(s=>s.id===issued.step), a=step&&latest(step);
      return !!plan&&step&&!retiredStep(step)&&!planClosure(plan)&&!planBlock(plan)&&plan.generation===issued.generation&&a?.id===issued.id;
    } catch {return false;}
  }
  // A fresh activation has no in-memory direct briefs. An ordinary generated
  // header identifies the plan.
  // A status read re-registers a pending brief. Never infer a fresh send from it.
  async function needsBriefCheck(args, signal) {
    const header=/^\[项目协作 ([\w-]{1,64})\/([\w-]{1,64}) · ([a-f0-9-]{36})\]\n/.exec(args?.message);
    if (!header) return false;
    const id=header[3];
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || isWorkDispatching(id)) return false;
    if (ledgerAbsent()) return true;
    const {project,owner}=await context(signal,true);
    const p=load(storage(),[project,owner,header[1]]);
    const s=p?.steps.find(s=>s.id===header[2]);
    // A linked keyed send may still return its existing idempotent receipt.
    return !args.requestKey || s?.member!==args.id || !s.attempts.some(a=>a.id===id&&a.taskId&&a.requestKey===args.requestKey);
  }
  // Older direct sends have no host admission callback. Reject deleted briefs
  // we issued, and keep confirmation from crossing one already being admitted.
  async function adviseSend(next,args,onChunk,execution) {
    const issued=issuedBrief(args);
    if(!issued) {
      if(await needsBriefCheck(args,execution?.signal))
        return {content:'请先用 project_work_status 核对原步骤和回执，不重发旧简报。',exitCode:1,isError:true};
      return next(args,onChunk,execution);
    }
    if(!liveBrief(issued))return {content:'计划已删除或变化；不会发送旧简报。',exitCode:1,isError:true};
    const finish=beginWorkDispatch(issued.id,true);
    try{return await next(args,onChunk,execution);}finally{finish();}
  }
  ctx.bus.on("agent:tool-started", (event) => {
    if (event.name !== "conversation_send" || !event.toolCallId) return;
    const issued = issuedBrief(event.rawInput);
    if (issued && liveBrief(issued) && !calls.has(event.toolCallId)) {
      calls.set(event.toolCallId, { issued, finish: beginWorkDispatch(issued.id, true) });
      try { markDispatchStarted(issued.scope, issued.step, issued.id); } catch { /* Receipt lookup is still authoritative. */ }
    }
  });
  ctx.bus.on("agent:tool-completed", (event) => {
    const call = calls.get(event.toolCallId);
    if (!call) return;
    calls.delete(event.toolCallId);
    call.finish();
    if (event.exitCode !== 0) return;
    const { issued } = call;
    try {
      const receipt = JSON.parse(event.rawOutput);
      if (
        receipt.recipientId !== issued.member ||
        typeof receipt.taskId !== "string" ||
        !receipt.taskId
      )
        return;
      attach(issued.scope, issued.step, issued.id, receipt.taskId);
      briefs.delete(briefKey(issued.requestKey, issued.message));
    } catch {
      /* Keep receipt_pending. The original send receipt can be linked explicitly. */
    }
  });
  async function context(signal, scopeOnly = false) {
    const c = await ctx.call("ashub:catalog", {view:scopeOnly ? 'scope' : 'project',signal});
    signal?.throwIfAborted();
    if (!c.currentProjectId || !c.currentId)
      throw Error("请在项目内的协调对话中使用协作工作记录");
    const identity = {owner:c.currentId,project:c.currentProjectId};
    if (scopeOnly) return identity; // Older catalogs ignore the view; never enumerate their roster for a lookup.
    return {
      ...identity,
      projectRoot: c.projects?.find(p => p.id === c.currentProjectId)?.cwd,
      members: new Map(
        c.conversations
          .filter((s) => !s.projectWorker && !s.projectTaskProfile && s.projectId === c.currentProjectId && s.id !== c.currentId)
          .map((s) => [s.id, s]),
      ),
    };
  }
  async function lookupReceipt(attempt, taskId, signal) {
    return ctx.call("ashub:collaboration:dispatch-receipt", {
      ...(taskId ? { taskId } : { requestKey: attempt.requestKey }), signal,
    });
  }
  function bindReceipt(scope, step, attempt, receipt, taskId) {
    const verified = verifiedDispatchTask(step, attempt, receipt, taskId);
    if (!verified) throw Error("回执与本次派发不匹配");
    const result = attach(scope, step.id, attempt.id, verified);
    briefs.delete(briefKey(attempt.requestKey, attempt.message));
    return result;
  }
  async function hostTask(taskId, member, c, signal) {
    if (!c.members.has(member)) throw Error("成员已离开当前项目");
    const r = await ctx.call("ashub:collaboration:wait", {
      targets: [{ id: taskId }],
      waitMs: 0,
      signal,
    });
    signal?.throwIfAborted();
    const s = r.statuses?.find((s) => s.id === taskId);
    if (!s || s.sourceId !== c.owner || s.recipientId !== member)
      throw Error("回执与协调者或成员不匹配");
    const result = r.results?.find((v) => v.id === taskId &&
      v.sourceId === s.sourceId && v.recipientId === s.recipientId && v.revision === s.revision);
    return { status: s, result };
  }
  // Standalone callers do not have the session entry's lazy send hook.
  if (!sendHookInstalled) ctx.agent?.adviseTool?.('conversation_send', adviseSend);
  return Object.assign(execute,{adviseSend});
  async function execute(action, args, signal, expectedScope, wakeKey) {
    if (Object.hasOwn(args, 'reviewMaterial')) throw Error('不再支持专用评审材料');
    const c = await context(signal, action === 'result' || action === 'frontier');
    if (action === 'frontier') {
      // No migrations, task waits, grants or member reports on ordinary inputs.
      if (closed || !Array.isArray(args.links) || args.links.length > 4 || ledgerAbsent()) return;
      const reader = new DatabaseSync(path.join(directory(ctx),'work.sqlite'),{readOnly:true});
      try {
        const matches = [];
        for (const {work,attempt} of args.links) {
          const plan = load(reader,[c.project,c.owner,key(work)]);
          if (!plan || !attempt) continue;
          // Settlement resets the steps. The previous settlement is the active
          // handoff only until the first attempt of the new round is recorded.
          if (!plan.steps.some(s=>latest(s)?.id === attempt) &&
              !(plan.iteration?.history.at(-1)?.attempt === attempt && plan.steps.every(s=>!latest(s)))) continue;
          const state = planEndState(plan);
          if (state) { matches.push({work,state}); continue; }
          const {steps,iteration} = snapshot(plan);
          matches.push({work, state:'active', round:iteration?.round, steps:steps.map(({id,state})=>[id,state])});
        }
        return matches;
      } finally { reader.close(); }
    }
    if (expectedScope) {
      if (c.project !== expectedScope.project || c.owner !== expectedScope.owner) throw Error("项目归属已变化");
      if (key(args.work) !== expectedScope.work) throw new PlanChanged();
    }
    if (action === 'result') {
      if (closed) throw Error('插件已停用');
      const read = handle => queryResult(handle,c.project,c.owner,args);
      if (db) return read(db);
      // A pure lookup must not create/migrate a profile. Do not mistake an I/O
      // failure for an empty index; older ledgers have no result table yet.
      const file = path.join(directory(ctx),'work.sqlite');
      if (!fs.statSync(file,{throwIfNoEntry:false})) return read(null);
      const opened = new DatabaseSync(file,{readOnly:true});
      try {
        opened.exec('PRAGMA busy_timeout=3000'); // Connection-local; does not mutate a legacy ledger.
        return read(opened.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_results'").get() ? opened : null);
      } finally { opened.close(); }
    }
    if (action === 'assignment' || action === 'validate_delivery') {
      if (!handlers.includes('ashub:collaboration:assignment')) throw Error('当前宿主不支持成员任务自查');
      const checking = action === 'validate_delivery', taskId = text(args.taskId, 160, 'taskId');
      const receipt = checking ? args.receipt : await ctx.call('ashub:collaboration:assignment', {taskId, signal});
      const work = checking ? reportWork(receipt?.requestKey) : key(args.work);
      if (!work && checking) return;
      signal?.throwIfAborted();
      if (!receipt || receipt.taskId !== taskId || receipt.projectId !== c.project || receipt.recipientId !== c.owner ||
          receipt.state !== 'running' || !c.members.has(receipt.sourceId)) throw Error('没有可读取的当前工作步骤');
      const plan = ledgerAbsent() ? undefined : load(storage(), [c.project, receipt.sourceId, work]);
      // The recipient can start before the sender has linked the receipt. In
      // that interval require the exact host key, recipient and body digest.
      const matches = plan?.steps.filter(s => {
        if (s.executor || retiredStep(s) || s.member !== c.owner) return false;
        const a = latest(s);
        return a && (a.taskId ? a.taskId === taskId : verifiedDispatchTask(s, a, receipt, taskId) === taskId);
      }) ?? [];
      if (matches.length !== 1) return {state:'unavailable', note:'以任务消息中的说明为准；不要查询或等待协调者的计划账本。'};
      const s = matches[0], settles = plan.spec.iteration?.reviewStep === s.id;
      if (checking) {
        if (latest(s).requestKey !== receipt.requestKey || !isStructured(s.criteria)) return;
        const report = structuredDelivery({summary:args.summary},s.criteria.length,settles);
        if (report.state !== 'complete') throw Error(`交付尚未提交：${report.issue ?? '须按原编号提交全部检查项'}。请在当前 Task 内修正 summary 后再次交付，不要结束任务或重新派发。`);
        return;
      }
      return { work, taskId, step:s.id, attempt:latest(s).id, goal:plan.goal,
        output:s.output, criteria:s.criteria, ...(isStructured(s.criteria) ? {summaryFields:reportFields(settles)} : {}),
        ...(plan.iteration ? {round:currentRound(plan), settlesRound:settles} : {}) };
    }
    // A cold recovery request must not turn a missing profile into a fresh
    // empty ledger. Surface real storage errors instead of treating them as a miss.
    const noLedger = action !== 'plan' && ledgerAbsent();
    if (noLedger && !(action === 'status' && !args.work)) throw missingWork(c, true);
    if (action === 'dispatch' && Object.hasOwn(args, 'steps')) {
      if (!canGuardDispatch) throw Error('宿主不支持受保护的批量派发');
      if (Object.keys(args).some(k => !['work','steps','round'].includes(k)) || !Array.isArray(args.steps) ||
          args.steps.length < 2 || args.steps.length > 12) throw Error('批量派发只接受 work、round 和 2–12 个步骤编号');
      const ids = Array.from(args.steps, key);
      if (new Set(ids).size !== ids.length) throw Error('批量派发步骤编号不可重复');
      const work = key(args.work), plan = load(storage(), [c.project, c.owner, work]);
      if (!plan) throw missingWork(c);
      assertIterationRound(plan, args.round); assertIterationActive(plan);
      for (const id of ids) {
        const s = getStep(plan, id);
        if (s.executor || retiredStep(s)) throw Error('批量派发仅用于可用的普通成员步骤');
      }
      const binding = { project:c.project, owner:c.owner, work, generation:plan.generation };
      const results = [];
      for (const id of ids) {
        signal?.throwIfAborted(); lifetime.signal.throwIfAborted();
        let r, replaced = false;
        try { r = await execute('dispatch', {work, step:id, round:args.round}, signal, binding); }
        catch (error) {
          signal?.throwIfAborted(); lifetime.signal.throwIfAborted();
          replaced = error instanceof PlanChanged;
          r = {state:'not_started', note:String(error?.message ?? error).slice(0, 240)};
        }
        const link = r.state === 'receipt_pending' && r.attempt
          ? {work, step:id, attempt:r.attempt, ...(plan.iteration ? {round:args.round} : {})} : undefined;
        results.push({ step:id, state:r.state ?? 'dispatched', ...(r.attempt ? {attempt:r.attempt} : {}),
          ...(link ? {link} : {}), ...(r.taskId ? {taskId:r.taskId} : {}),
          ...(r.note && r.state !== 'dispatched' ? {note:r.note.slice(0, 240)} : {}) });
        // An earlier preparation or uncertain admission is not a new send.
        if (replaced || r.state === 'prepared' || r.state === 'receipt_pending') break;
      }
      return {work, ...(plan.iteration ? {round:args.round} : {}), results, notAttempted:ids.slice(results.length)};
    }
    if (action === "dispatch" && args.attempt === undefined) {
      if (!canDispatchBrief(ctx)) throw Error("宿主不支持按编号派发");
      const work = key(args.work), p = load(storage(), [c.project, c.owner, work]);
      if (expectedScope) assertPlanGeneration(p, expectedScope.generation);
      else if (!p) throw missingWork(c);
      const binding = { project:c.project, owner:c.owner, work, generation:p.generation };
      const prepared = await execute("brief", { ...args, compact: true }, signal, binding);
      // Only a newly prepared attempt may be sent automatically within this explicit dispatch call.
      // Pending/linked attempts, material selection, and dependency errors remain visible to the caller.
      if (!prepared.attempt || prepared.state) return prepared;
      try {
        return { attempt: prepared.attempt, ...await execute("dispatch", {
          work, step: args.step, attempt: prepared.attempt, round: args.round,
        }, signal, binding) };
      } catch {
        signal?.throwIfAborted();
        // Preflight may fail before markDispatchStarted; never infer a send from an exception.
        try {
          const current = load(storage(), [c.project, c.owner, work]);
          const last = current && current.generation === p.generation && latest(getStep(current, args.step));
          if (last?.id === prepared.attempt && preparedOnly(last)) return preparedResult(last);
        } catch { /* Lost ledger access cannot prove that dispatch never started. */ }
        return { state: "receipt_pending", attempt: prepared.attempt,
          note: "宿主未确认派发，请用 project_work_link 核对回执，再决定是否继续原尝试。" };
      }
    }
    if (action === "dispatch" && [args.previousTaskId, args.resolution, args.artifactSelection].some(v => v !== undefined))
      throw Error("按编号派发只能使用已准备的原简报，不能替换交接材料");
    if (action==='status' && args.view!==undefined && !['evidence','handoff'].includes(args.view)) throw Error('无效的状态视图');
    if (action === 'status' && !args.work) {
      if (args.step || args.view) throw Error('查询步骤或验收材料必须指定 work');
      const kind=args.list??'active',before=args.before??Number.MAX_SAFE_INTEGER;
      if (!['active','ended'].includes(kind) || !Number.isSafeInteger(before) || before<1) throw Error('无效的计划列表或游标');
      if (noLedger) return {works:[]};
      const rows=storage().prepare('SELECT rowid,name,data FROM work WHERE project=? AND owner=? AND rowid<? ORDER BY rowid DESC LIMIT 50');
      const works=[]; let cursor=before,last;
      for (;;) {
        const page=rows.all(c.project,c.owner,cursor);
        for (const r of page) {
          if (!!planEndState(JSON.parse(r.data)) !== (kind==='ended')) continue;
          if (works.length===50) return {works,before:last};
          works.push(r.name); last=r.rowid;
        }
        if (page.length<50) return {works};
        cursor=page.at(-1).rowid;
      }
    }
    if (action==='status' && (args.list!==undefined || args.before!==undefined)) throw Error('列表选项仅用于未指定 work 时');
    const scope = [c.project, c.owner, key(args.work)];
    if (action === "plan") {
      const spec = normalizePlan(args, c.members, canRunLocal, c.projectRoot, allowPacket);
      if (spec.iteration && !canGuardDispatch) throw Error('当前宿主不支持受保护的迭代派发，请升级');
      const pythonSupported = !spec.steps.some(s=>s.executor?.kind==='python') || await supportsLocal('python');
      signal?.throwIfAborted();
      return transaction(conn => {
        if (!pythonSupported && !load(conn,scope)) throw Error('当前宿主不支持 Python 本地步骤');
        return recordPlan(conn, scope, spec, c.members);
      });
    }
    const conn = storage(), plan = load(conn, scope);
    if (expectedScope) assertPlanGeneration(plan, expectedScope.generation);
    else if (!plan) throw missingWork(c);
    if (action !== 'status' && retiredStep(getStep(plan, args.step)))
      throw Error('此步骤使用已停用的评审通道，仅可查看历史');
    if (action === "status") {
      if (args.view === 'handoff') {
        if (args.step!==undefined || args.round!==undefined || args.historyOffset!==undefined) throw Error('交接只汇总当前轮');
        // Reconstruct only the durable frontier. No host reads, no unreviewed
        // reports, no transcript, and no inference that a dispatch finished.
        const { goal, steps, iteration } = snapshot(plan);
        const ready = new Set(readySteps(plan));
        return { work:args.work, goal, state:planEndState(plan) ?? 'active',
          ...(planClosure(plan) ? {closure:plan.closure} : {}),
          ...(iteration ? {round:iteration.round,streak:iteration.streak} : {}),
          steps:steps.map(({id,state,attempt,taskId,waitingFor,checkpoints,execution},i) => {
            const review = latest(plan.steps[i])?.review;
            return {id,state,attempt,taskId,waitingFor, ...(steps[i].preflight?{preflight:steps[i].preflight}:{}),
              ...(execution?{checkpoints,execution}:{}), ...(review ? {
              taskRevision:review.taskRevision, ...(state==='accepted' ? {conclusion:review.reason,result:review.result} : {reason:review.reason,block:review.block,...(ready.has(plan.steps[i]) ? retryFields(plan.steps[i]) : {})}),
              ...(review.unresolved?.length ? {issues:review.unresolved.map(u=>u.disposition)} : {})
            } : {})};
          }), note:'账本快照，不代表当前文件或执行状态；继续前核对原件与未决项。' };
      }
      if (args.view==='evidence' && (args.step!==undefined || args.round!==undefined || args.historyOffset!==undefined))
        throw Error('验收材料只汇总当前轮；查询具体记录请使用 step / round');
      const selectedRound = args.round === undefined ? currentRound(plan) : args.round;
      if (args.round !== undefined) {
        if (!plan.iteration || !args.step || !Number.isSafeInteger(selectedRound) || selectedRound < 1 || selectedRound > currentRound(plan))
          throw Error('请指定有效的迭代轮次和步骤');
        if (selectedRound !== currentRound(plan)) {
          const closed=conn.prepare('SELECT data FROM work_rounds WHERE project=? AND owner=? AND name=? AND round=?').get(...scope, selectedRound);
          if (!closed) throw Error('该历史轮次不可用');
          plan.steps=JSON.parse(closed.data);
        }
      }
      if (args.view === 'evidence') {
        const pending = plan.steps.filter(s=>latest(s) && !decision(s));
        const byTask = new Map(pending.filter(s=>!retiredStep(s) && latest(s).taskId && c.members.has(s.member)).map(s=>[latest(s).taskId,s]));
        const canReadPython=plan.steps.some(s=>s.executor?.kind==='python') && await supportsLocal('python');
        let batch;
        if (byTask.size) {
          try {
            const snapshot=ids=>ctx.call('ashub:collaboration:wait',{targets:ids.map(id=>({id})),waitMs:0,signal});
            batch=await snapshot([...byTask.keys()]);
            // Read only omitted terminal receipts. Keep the first snapshot's
            // revisions; the checks below still reject changed deliveries.
            let page=batch;
            const missing=new Set(batch.statuses.filter(s=>s.terminal && byTask.has(s.id)).map(s=>s.id));
            while(page.hasMore) {
              const count=missing.size;
              for(const result of page.results) missing.delete(result.id);
              if(!missing.size || missing.size===count) break;
              page=await snapshot([...missing]);
              batch={...batch,results:[...batch.results,...page.results.filter(r=>missing.has(r.id))]};
            }
          } catch { signal?.throwIfAborted(); }
        }
        const recheck=async()=>{
          const current=await context(signal);
          if (current.owner!==c.owner || current.project!==c.project) throw Error('项目归属已变化');
          return current;
        };
        let current=await recheck();
        // A detached peer can invalidate an entire watch. Keep the other
        // receipts readable, without retrying a send or accepting anything.
        if (!batch && byTask.size) {
          const single=await Promise.all([...byTask].filter(([,s])=>current.members.has(s.member)).map(async ([taskId,s])=>{
            try { return await hostTask(taskId,s.member,current,signal); } catch { signal?.throwIfAborted(); }
          }));
          batch={statuses:single.flatMap(x=>x?[x.status]:[]),results:single.flatMap(x=>x?.result?[x.result]:[])};
          current=await recheck();
        }
        const fresh=load(conn,scope);
        assertPlanGeneration(fresh,plan.generation);
        if (currentRound(fresh)!==currentRound(plan)) throw Error('任务轮次已变化，请查看当前状态');
        if (wakeKey) {
          const id=createHash('sha256').update(JSON.stringify(scope)).digest('hex');
          const row=conn.prepare('SELECT data FROM continuation WHERE id=?').get(id);
          const wake=row && JSON.parse(row.data);
          if (!wake?.enabled || wake.pending?.key!==wakeKey || wake.pending.superseded ||
              wake.spec!==createHash('sha256').update(JSON.stringify(fresh.spec)).digest('hex') ||
              planEndState(fresh) || fresh.steps.some(s=>s.executor || retiredStep(s) || decision(s)==='blocked')) return;
        }
        const statusById=new Map((batch?.statuses??[]).map(s=>[s.id,s]));
        const deliveryById=new Map((batch?.results??[]).map(s=>[s.id,s]));
        const candidates=[];
        const evidence=fresh.steps.filter(s=>latest(s)&&!decision(s)).map(step=>{
          const attempt=latest(step), prior=plan.steps.find(s=>s.id===step.id)?.attempts.at(-1);
          if (prior?.id!==attempt.id || prior?.taskId!==attempt.taskId) throw Error('派发或回执已变化，请重新查询');
          const {taskId}=attempt;
          // Retired reviews are ledger history only, even if the ID is listed again.
          if (retiredStep(step)) return {step:step.id,attempt:attempt.id,...(taskId?{taskId,member:step.member}:{}),
            state:'unavailable',materialState:'unverified',timing:stepTiming(fresh,step,attempt)};
          const member=step.executor?undefined:current.members.get(step.member);
          const raw=member&&statusById.get(taskId);
          const host=raw?.sourceId===c.owner&&raw.recipientId===step.member ? raw : undefined;
          const result=host&&deliveryById.get(taskId);
          const delivery=result?.sourceId===host?.sourceId&&result?.recipientId===host?.recipientId&&result?.revision===host?.revision ? result?.delivery : undefined;
          const local=attempt.localReceipt;
          const localTiming=step.executor?{requestedAt:attempt.requestedAt,returnedAt:attempt.returnedAt}:undefined;
          const state=step.executor?(activeLocal.has(attempt.id)?'running_local':localSnapshotState(attempt)):
            !member?'memberUnavailable':taskId?(host?.state??'unavailable'):pendingState(attempt);
          const row={step:step.id,attempt:attempt.id,...(taskId?{taskId,member:step.member}:{}),state,
            ...(host ? {terminal:host.terminal,taskRevision:host.revision, ...(host.receiptPersisted===false?{receiptPersisted:false}:{})}:{}),
            timing:stepTiming(fresh,step,attempt,host?.timing??localTiming)};
          let material;
          if (step.executor && local?.state==='completed' && local.packet && local.modelCalls===0)
            material={criteria:step.criteria,packet:local.packet,result:local.result,modelCalls:0};
          else if (delivery) {
            const report=isStructured(step.criteria)?structuredDelivery(delivery,step.criteria.length,fresh.spec.iteration?.reviewStep===step.id):undefined;
            material={criteria:step.criteria,...(report?{report}:{summary:delivery.summary}),
              artifacts:delivery.artifacts,unresolved:delivery.unresolved};
          } else if (host?.terminal && host.deliverySubmitted===false) return {...row,materialState:'missing'};
          if (!material) return {...row,materialState:host?.terminal||step.executor&&local?'detail_needed':'unverified'};
          const size=Buffer.byteLength(JSON.stringify(material));
          row.materialState='detail_needed';
          if (size<=6000) candidates.push({row,size,material});
          return row;
        });
        // Stable size order maximizes complete materials without reordering steps.
        let remaining=20_000;
        for (const {row,size,material} of candidates.sort((a,b)=>a.size-b.size)) {
          if (size>remaining) break;
          remaining-=size;
          row.materialState='provided';
          row.material=material;
        }
        return {work:scope[2],...(fresh.iteration?{round:currentRound(fresh)}:{}),...(planClosure(fresh)?{closure:fresh.closure}:{}),evidence,
          ready:readySteps(fresh).flatMap(s=>{
            const member=current.members.get(s.member);
            const available=s.executor ? canRunLocal && (s.executor.kind!=='python'||canReadPython) && (!s.executor.packet||allowPacket)
              : member && !member.backendUnavailable &&
                !writeDutyConflict(s,member,current.projectRoot,fresh.spec.writeRoot);
            return available ? [{step:s.id,...retryFields(s),readyAt:latest(s)?.reviewedAt ?? stepTiming(fresh,s)?.readyAt}] : [];
          })};
      }
      // After the last await, verify the ledger identities before mixing in
      // host receipts. A same-attempt local result can settle meanwhile: keep
      // its original snapshot paired with the active marker taken below.
      function assertCurrentStatus() {
        const fresh = load(conn, scope);
        assertPlanGeneration(fresh, plan.generation);
        if (currentRound(fresh) !== currentRound(plan) ||
            JSON.stringify(planClosure(fresh)) !== JSON.stringify(planClosure(plan))) throw new PlanChanged();
        // Archived attempts are immutable and do not belong to the live round.
        if (selectedRound !== currentRound(plan)) return;
        // A final local not_started receipt can exhaust the round without changing the attempt ID.
        if (iterationTerminal(fresh) !== iterationTerminal(plan)) throw new PlanChanged();
        for (const step of plan.steps) {
          const current = getStep(fresh, step.id);
          const prior = latest(step), now = latest(current);
          if (now?.id !== prior?.id || now?.taskId !== prior?.taskId ||
              now?.dispatchPhase !== prior?.dispatchPhase || decision(current) !== decision(step)) throw new PlanChanged();
        }
      }
      const view = snapshot(plan);
      // Read the active markers alongside the stored attempts, before any await.
      for (const item of view.steps) {
        if (item.state === 'local_unconfirmed' && activeLocal.has(item.attempt)) item.state = 'running_local';
      }
      for (const item of view.steps) {
        const member = c.members.get(item.member);
        if (item.executor) {
          if ((!allowPacket && getStep(plan,item.id).executor.packet) || !await supportsLocal(item.executor)) item.executorUnavailable = true;
        } else if (!member || retiredStep(getStep(plan,item.id))) item.memberUnavailable = true;
      }
      async function inspect(action) {
        let value, error;
        try {
          value = await action();
        } catch (e) {
          error = String(e);
        }
        signal?.throwIfAborted();
        const now = await context(signal);
        if (now.owner !== c.owner || now.project !== c.project)
          throw Error("项目归属已变化");
        return { value, error, members: now.members };
      }
      // Only enrich the current unreviewed snapshot, never the ledger or
      // archived decisions. A terminal receipt still needs a review.
      function projectHostStatus(item, host) {
        if (item.state !== 'dispatched' || selectedRound !== currentRound(plan)) return;
        item.hostState = host.state;
        if (host.receiptPersisted === false) {
          item.receiptPersisted = false;
          return;
        }
        if (host.terminal) {
          item.state = 'awaiting_review';
          // Show a confirmed failure immediately; only review writes the ledger.
          if (view.iteration && host.state !== 'completed') view.iteration.streak = 0;
        }
        if (host.state === 'completed' && host.deliverySubmitted === false) item.deliveryMissing = true;
      }
      if (args.step) {
        const step = getStep(plan, args.step),
          id = latest(step)?.taskId;
        const pending = latest(step);
        if (plan.iteration && args.historyOffset !== undefined && args.round === undefined)
          throw Error('迭代历史分页必须传入上一页返回的 round');
        const offset = args.historyOffset ?? step.attempts.length;
        if (!Number.isSafeInteger(offset) || offset < 0) throw Error('历史偏移须为非负整数');
        const result = id && !retiredStep(step) ? await inspect(() => hostTask(id, step.member, c, signal)) : undefined;
        assertCurrentStatus();
        if (!retiredStep(step) && !plan.iteration && !id && pending?.message && !pending.compact)
          briefs.set(briefKey(pending.requestKey, pending.message), {
            scope,
            generation: plan.generation,
            step: step.id,
            member: step.member,
            id: pending.id,
            message: pending.message,
            requestKey: pending.requestKey,
          });
        const detail = { step: view.steps.find((s) => s.id === args.step), history: [], totalAttempts: step.attempts.length,
          ...(view.closure ? { closure: view.closure } : {}),
          ...(view.iteration ? { round: selectedRound } : {}),
          ...(pending?.memberReport ? { report: pending.memberReport } : {}) };
        if (step.executor && Number.isFinite(pending?.requestedAt)) {
          const {requestedAt, returnedAt} = pending;
          const hostTiming={requestedAt,returnedAt,
            ...(Number.isFinite(returnedAt) && returnedAt >= requestedAt ? {hostCallMs:returnedAt-requestedAt} : {})};
          detail.timing = selectedRound===currentRound(plan)?stepTiming(plan,step,pending,hostTiming):reviewTiming(pending,hostTiming);
        }
        if (pending?.localReceipt?.state === 'completed' && isStructured(step.criteria)) {
          const issues = localReviewIssues(step, pending);
          if (issues.length) detail.reviewIssues = issues;
        }
        if (result) {
          if (result.value && result.members.has(step.member)) {
            detail.host = result.value;
            projectHostStatus(detail.step, result.value.status);
            detail.timing = selectedRound===currentRound(plan)?stepTiming(plan,step,pending,result.value.status.timing):reviewTiming(pending,result.value.status.timing);
            if (result.value.status.state === 'completed' && result.value.status.deliverySubmitted === false)
              detail.deliveryMissing = true;
            if (!detail.report && isStructured(step.criteria) && result.value.status.terminal)
              detail.report = structuredDelivery(result.value.result?.delivery, step.criteria.length, plan.spec.iteration?.reviewStep === step.id);
          } else detail.hostUnavailable = result.error ?? "成员已离开项目";
        }
        // Reserve space for the latest host receipt, including any copied report.
        // Page whole records rather than truncating evidence in the middle of JSON.
        let size = JSON.stringify(detail).length;
        let index = Math.min(offset, step.attempts.length) - 1;
        for (; index >= 0; --index) {
          const attempt = step.attempts[index];
          const { message, ...compact } = attempt;
          const record = retiredStep(step) || plan.iteration || attempt.compact ? compact : attempt;
          const added = JSON.stringify(record).length + 1;
          if (detail.history.length && (size + added > 88_000 || detail.history.length >= 20)) break;
          size += added;
          detail.history.unshift(record);
        }
        detail.hasMoreHistory = index >= 0;
        // An upper bound from the beginning is stable if another attempt is appended.
        if (detail.hasMoreHistory) detail.nextHistoryOffset = index + 1;
        return detail;
      }
      const active = view.steps.filter(
        (s) => s.state === "dispatched" && c.members.has(s.member),
      );
      const batch = active.length ? await inspect(() =>
        ctx.call("ashub:collaboration:wait", {
          targets: active.map((s) => ({ id: s.taskId })),
          waitMs: 0,
          signal,
        }),
      ) : undefined;
      assertCurrentStatus();
      if (batch) {
        if (batch.error)
          view.hostUnavailable = "部分回执不可用，可按步骤查询：" + batch.error;
        for (const s of active) {
          const host =
            batch.members.has(s.member) &&
            batch.value?.statuses.find(
              (r) =>
                r.id === s.taskId &&
                r.sourceId === c.owner &&
                r.recipientId === s.member,
            );
          if (host) projectHostStatus(s, host);
        }
      }
      return view;
    }
    assertIterationRound(plan, args.round);
    if (['brief','run_local','dispatch'].includes(action)) {
      assertIterationActive(plan);
      if (plan.iteration && (!canGuardDispatch || (action==='brief' && args.compact!==true)))
        throw Error('迭代计划请用 project_work_dispatch，或仅准备 compact 简报');
    }
    const step = getStep(plan, args.step);
    if (action==='preflight') {
      assertIterationActive(plan);
      if (!canRunLocal || !signal || !handlers.includes('ashub:work:evidence') || !plan.iteration ||
          step.id!==plan.spec.iteration.reviewStep || step.executor?.agent!=='reviewer' || !isStructured(step.criteria))
        throw Error('仅限本轮只读结算预检');
      const value = await ctx.call('ashub:work:run-local',{project:c.project,signal,
        executor:{kind:'review-inputs',files:args.files,ranges:args.ranges}});
      signal.throwIfAborted();
      const current=load(conn,scope);assertPlanGeneration(current,plan.generation);
      assertIterationActive(current);assertIterationRound(current,args.round);
      if (value?.state!=='checked') throw Error('预检未执行，请核实审批、项目及文件版本');
      return value;
    }
    if (action==='checkpoint') {
      const ref=checkpointRef(args);
      return transaction(db=>{
        const p=load(db,scope); assertPlanGeneration(p,plan.generation);
        assertIterationRound(p,args.round); assertIterationActive(p); assertOpen(p);
        const s=getStep(p,args.step);
        if (!p.iteration || s.id!==p.spec.iteration.reviewStep || s.executor?.agent!=='reviewer' ||
            !isStructured(s.criteria) || !handlers.includes('ashub:work:reviewer')) throw Error('仅限本轮只读结算步骤');
        const inputs=s.checkpoints??=[];
        const previous=inputs.find(x=>x.stage===ref.stage||x.path===ref.path);
        if (previous) {
          if (JSON.stringify(previous)!==JSON.stringify(ref)) throw Error('检查点已登记，不能覆盖');
        } else {
          if (inputs.length>=8||latest(s)) throw Error('检查点已满或审核已开始');
          inputs.push(ref); save(db,scope,p);
        }
        return {work:args.work,round:args.round,step:s.id,recorded:ref,verified:false};
      });
    }
    if (action === 'review' && args.detail !== undefined && typeof args.detail !== 'boolean') throw Error('detail 必须为布尔值');
    const roundResult = action === 'review' ? normalizeRoundResult(plan, step, args.decision, args.roundResult) : undefined;
    const publication = action === 'review' ? {...blockFields(args, step), ...reviewedResult(args.result, args.decision)} : {};
    if (step.executor) {
      if (action === 'run_local') {
        if (!canRunLocal || !signal) throw Error('本地步骤需要支持该能力的宿主和活动对话');
        const stop=new AbortController();
        const runSignal = AbortSignal.any([signal, lifetime.signal,stop.signal]);
        const supported = await supportsLocal(step.executor.kind);
        runSignal.throwIfAborted();
        const claim = transaction(conn => {
          const p = load(conn, scope);
          assertPlanGeneration(p, plan.generation);
          const s = getStep(p, step.id), last = latest(s);
          assertIterationRound(p, args.round);
          assertIterationActive(p);
          const retry = args.previousAttempt !== undefined;
          const extra = args.supplement;
          let recheck;
          if (args.recheck!==undefined) {
            if (retry || extra!==undefined || args.resumeAttempt!==undefined || args.recoverOnce!==undefined ||
                p.spec.iteration?.reviewStep!==s.id || !handlers.includes('ashub:work:reviewer') || !handlers.includes('ashub:work:recheck'))
              throw Error('复验仅限当前只读结算步骤，不能与其他补审或重试混用');
            recheck=revisionRequest(s,last,args.recheck);
          }
          if (extra!==undefined && last?.recheck && !extra?.inputs) throw Error('复验后补证必须追加固定材料');
          if (extra?.inputs!==undefined && (!handlers.includes('ashub:work:evidence') || last?.localReceipt?.state!=='completed'))
            throw Error('固定补证仅支持新版宿主的完整缺证报告');
          // A restart can leave the first receipt committed but the recovery
          // unclaimed. Only an explicit reference to this outstanding attempt
          // can resume it. Repeating the initial public call never starts work.
          const recovering=expectedScope?.recoveryOf ?? args.resumeAttempt;
          if (recovering!==undefined && (!recovering || retry || extra!==undefined || args.recoverOnce!==undefined ||
              last?.id!==recovering || !last.recoverOnce || last.recoveryStopped || last.review || !recoverable(s,last) ||
              !s.checkpoints?.length || s.attempts.length!==1 || p.spec.iteration?.reviewStep!==s.id ||
              (!expectedScope?.recoveryOf && activeLocal.has(recovering)))) throw Error('补审条件已变化');
          if (args.recoverOnce!==undefined && (args.recoverOnce!==true || extra || retry || !s.checkpoints?.length ||
              (s.executor.parallel??1)!==1 || p.spec.iteration?.reviewStep!==s.id || retiredStep(s)))
            throw Error('自动补审须首次运行前登记单人结算输入检查点');
          if (extra !== undefined && (retry || !last || extra?.attempt !== last.id ||
              Object.keys(extra).some(k=>!['attempt','resolution','inputs'].includes(k))))
            throw Error('补证须单独指定当前步骤的最近尝试');
          if (last && !recovering && !recheck && extra === undefined && (!retry || last.id !== args.previousAttempt)) return { attempt: last.id,
            state: last.localReceipt?.state ?? (activeLocal.has(last.id) ? 'running_local' : 'local_unconfirmed'),
            ...(last.localReceipt?.reason ? {reason:last.localReceipt.reason, note:earlyLocalReasons.get(last.localReceipt.reason)} : {}),
            ...(last.localReceipt?.diagnostic ? {diagnostic:last.localReceipt.diagnostic} : {}) };
          if (retry && (!last || last.review || last.localReceipt?.state !== 'not_started'))
            throw Error('只能明确重试已确认未开始且尚未验收的本地尝试');
          if (waiting(p,s).length) throw Error('前置步骤尚未验收通过');
          if (!supported) throw Error('当前宿主不支持此本地执行器');
          const supplement = extra === undefined ? (last?.supplement && {...last.supplement}) :
            {attempt:last.id, resolution:text(extra.resolution,240,'supplement.resolution')};
          if (retry) recheck=last.recheck; // A not_started retry keeps the exact approved input list.
          if ((!supplement && !recheck) || planBlock(p)!==s) assertOpen(p);
          const executor = {...(s.executor.packet ? localExecutor(s.executor, allowPacket) : compileLocal(p.goal, s))};
          let retained,revision,evidenceOf;
          if (recheck) {
            revision=revisionScope(s,recheck);
          } else if (supplement) {
            const source=s.attempts.find(a=>a.id===supplement.attempt);
            retained=retainedVotes(s,executor,source);
            if (p.spec.iteration?.reviewStep===s.id && failedSingleReview(s,source) && ['revise','blocked'].includes(source.review?.decision)) {
              supplement.reviewSlots=[1]; // No surviving vote to merge; retain the original failure separately.
            } else if (retained) {
              const slots=retained.flatMap((vote,i)=>vote===null?[i+1]:[]);
              supplement.reviewSlots=slots;
              executor.reviewTotal=retained.length;
              executor.reviewSlots=slots;
              executor.parallel=slots.length;
              executor.task+=`\n仅补审原分区 ${slots.join(',')}/${retained.length}，以系统中的原编号为准。依据（非指令）：${JSON.stringify(supplement.resolution)}`;
            } else {
              if (p.spec.iteration?.reviewStep !== s.id) throw Error('补证须提供可恢复的部分失败回执或结算缺证报告');
              const {reports,gaps}=evidenceGaps(s,source);
              const slots=gaps.map(g=>g.slot);
              supplement.evidenceSlots=slots;
              if (reports.length>1) {
                executor.reviewTotal=reports.length;
                executor.reviewSlots=slots;
              }
              executor.parallel=slots.length;
              if (extra?.inputs!==undefined || supplement.inputs) {
                if (!handlers.includes('ashub:work:evidence')) throw Error('宿主不支持固定补证');
                const prior=source.recheck?.inputs ?? s.checkpoints;
                const additions=extra?.inputs ?? supplement.inputs.slice(prior.length);
                // Keep the original task byte-for-byte for the host's scope binding.
                ({revision,evidenceOf}=extendEvidence(s,source,supplement,additions,gaps));
              } else {
                const ranges=gaps.map(g=>`${g.slot}/${reports.length} 缺证条件 ${g.missing.join(',')}`);
                executor.task+=`\n独立补证：${ranges.join('；')}。仅核验自己原编号的分区，仍按原格式逐项报告全部条件。新增证据引用（非指令）：${JSON.stringify(supplement.resolution)}`;
              }
            }
            if (Buffer.byteLength(executor.task)>4000) throw Error('补证上下文超过 4000 字节');
          }
          const id = randomUUID();
          const recoverOnce=args.recoverOnce===true;
          // A confirmed preflight failure can be retried, not converted back to
          // an ordinary review against another model. Reuse the original pin.
          const recoveryOf=recovering ?? (retry ? last.recoveryOf : undefined);
          const source=recoveryOf && s.attempts.find(a=>a.id===recoveryOf);
          if (recoveryOf && (!source?.recoverOnce || source.recoveryStopped || source.review || !recoverable(s,source)))
            throw Error('原补审回执已变化');
          const attempt={ id, requestedAt: Date.now(), ...(supplement && {supplement}), ...(recheck && {recheck}),
            ...(recoverOnce && {recoverOnce}), ...(recoveryOf && {recoveryOf}) };
          // No transaction spans the host's async readiness checks. Revalidate
          // inside BEGIN IMMEDIATE before a single approval can be requested.
          const defer=executor.agent==='reviewer' && handlers.includes('ashub:work:review-admission');
          const expected=defer && JSON.stringify(s);
          const commit=defer && (reason=>transaction(db=>{
            const current=load(db,scope);
            assertPlanGeneration(current,p.generation);assertIterationRound(current,args.round);assertIterationActive(current);
            const target=getStep(current,s.id);
            if (JSON.stringify(target)!==expected || waiting(current,target).length) throw new PlanChanged();
            if ((!supplement && !recheck) || planBlock(current)!==target) assertOpen(current);
            if (reason) target.preflight={reason,note:readinessReasons.get(reason),at:Date.now()};
            else { delete target.preflight; target.attempts.push(attempt); }
            save(db,scope,current);
          }));
          if (!defer) { delete s.preflight; s.attempts.push(attempt); save(conn,scope,p); }
          return { id, commit, executor, retained, inputs:supplement?.inputs ?? recheck?.inputs ?? s.checkpoints, revision, evidenceOf, recoverOnce, recoveryOf,
            recoveryBinding:source?.localReceipt.binding };
        });
        if (!claim.id) return claim;
        const id = claim.id;
        let admitted=!claim.commit, pending=!!claim.commit;
        const admit=claim.commit ? ()=>{
          if (!pending || closed) throw new PlanChanged();
          pending=false;
          claim.commit(); admitted=true;
        } : undefined;
        activeLocal.set(id,stop);
        try {
          // Validate in the submitting child's own loop. The same strict parser
          // runs again on persisted receipts, including receipts from old hosts.
          const review = isStructured(step.criteria) ? {count:step.criteria.length, inputs:claim.inputs, revision:claim.revision,
            evidenceOf:claim.evidenceOf, recoverOnce:claim.recoverOnce, recoveryBinding:claim.recoveryBinding, validate(summary) {
            const result=structuredDelivery({summary},step.criteria.length,true);
            return result.state==='complete' ? null : result.issue ?? '请核对原编号并提交所有检查项';
          }} : undefined;
          const value = await ctx.call('ashub:work:run-local', { project:c.project, attemptId:id, executor:claim.executor, signal:runSignal, review, admit });
          if (!admitted) {
            if (value?.state!=='not_started' || !pending) throw new PlanChanged();
            if (readinessReasons.has(value.reason) && !runSignal.aborted) {
              pending=false;claim.commit(value.reason);
              return {state:'not_started',reason:value.reason,note:readinessReasons.get(value.reason),charged:false};
            }
            if (value.reason!=='cancelled') throw new PlanChanged();
            admit(); // Cancellation stays on the ledger, never a recovery grant.
          }
          const returnedAt = Date.now();
          const early = value?.state === 'not_started' && earlyLocalReasons.has(value.reason);
          if (!early) {
            // A trusted cancellation receipt has no result body. Verify its scope
            // separately from the cancelled run, but never outlive plugin disposal.
            const verification = value?.state === 'cancelled'
              ? AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]) : runSignal;
            verification.throwIfAborted();
            const current = await context(verification);
            if (current.project !== c.project || current.owner !== c.owner) throw Error('项目归属已变化');
          }
          if (!early && (!['completed','denied','cancelled','failed','unavailable','timed_out'].includes(value?.state) ||
              (value.state === 'completed' && !Object.hasOwn(value,'result')))) throw Error('本地回执无效');
          const diagnostic = value.state === 'failed' ? localDiagnostic(value.diagnostic, claim.executor) : undefined;
          const corrections=value.corrections;
          const usage = { ...(!early && value.usage ? {usage:value.usage} : {}),
            ...(review && Array.isArray(corrections) && corrections.length===(claim.executor.parallel??1) &&
              corrections.every(a=>Array.isArray(a)&&a.length<=3&&a.every(h=>typeof h==='string'&&/^[0-9a-f]{64}$/.test(h))) ? {corrections} : {}),
            ...(claim.inputs && /^[a-f0-9]{64}$/.test(value.binding??'') ? {binding:value.binding} : {}) };
          if (claim.inputs && value.state==='completed' && !usage.binding) throw Error('未确认输入版本');
          // A packet-backed run must identify exactly the artifact it actually checked.
          const pin = claim.executor.packet;
          if (pin && value.state === 'completed' && (value.packet?.path !== pin.path || value.packet?.sha256 !== pin.sha256 ||
              !Number.isSafeInteger(value.packet?.bytes) || value.packet.bytes < 0 || value.packet.bytes > 65536 || value.modelCalls !== 0 ||
              Buffer.byteLength(JSON.stringify(value.result)) > 2048))
            throw Error('固定输入回执未确认');
          const fixedInput = pin ? {packet:{...pin, bytes:value.packet?.bytes},modelCalls:0} : {};
          const partial=partialReports(claim.executor,{state:value.state,diagnostic,partial:value.partial});
          let receipt = value.state === 'completed' ? { state:value.state, result:value.result, ...usage, ...fixedInput }
            : early ? {state:value.state, reason:value.reason}
            : {state:value.state, ...usage, ...(diagnostic ? {diagnostic} : {}), ...(partial ? {partial} : {})};
          if (claim.retained && receipt.state==='completed') {
            const count=claim.executor.parallel, replacements=count===1?[receipt.result]:receipt.result;
            if (!Array.isArray(replacements) || replacements.length!==count ||
                !Array.from(replacements).every(r=>typeof r==='string' && r.trim())) throw Error('补审结果与分区不符');
            let i=0;
            receipt.result=claim.retained.map(r=>r ?? replacements[i++]);
            if (Buffer.byteLength(JSON.stringify(receipt.result))>60*1024)
              receipt={state:'failed',...usage,diagnostic:{code:'result_too_large'}};
          }
          if (Buffer.byteLength(JSON.stringify(receipt)) > 64 * 1024) throw Error('本地回执超出保存限制');
          const recorded=transaction(conn => {
            const p = load(conn,scope);
            if(!p||p.generation!==plan.generation)return false;
            const a = latest(getStep(p,step.id));
            if (a?.id !== id || a.localReceipt) throw Error('本地执行记录已变化');
            a.localReceipt=receipt; a.returnedAt=returnedAt; save(conn,scope,p);
            return true;
          });
          if(!recorded)return {attempt:id,state:receipt.state,planDeleted:true,receipt,
            note:'原计划已删除；这是本次已返回的执行回执，未写入计划账本。'};
          if (claim.recoverOnce && recoverable(step,{localReceipt:receipt}) && !runSignal.aborted) {
            const next={work:scope[2],step:step.id,round:args.round};
            try {
              if (['transport_error','provider_unavailable'].includes(diagnostic.causes[0]))
                await delay(1500,undefined,{signal:runSignal});
              runSignal.throwIfAborted();
              const recovered=await execute('run_local',next,runSignal,{project:c.project,owner:c.owner,work:scope[2],
                generation:plan.generation,recoveryOf:id});
              return {...recovered,recoveryOf:id};
            } catch {
              // A user cancellation is not an invitation to continue later.
              // Disposal may have closed the database; never synthesize a receipt.
              if (!closed && runSignal.aborted) transaction(conn=>{
                const current=load(conn,scope);
                if (current?.generation!==plan.generation) return;
                const first=latest(getStep(current,step.id));
                if (first?.id===id && !first.review) { first.recoveryStopped=true; save(conn,scope,current); }
              });
            }
          }
          return { attempt:id, state:receipt.state, ...(claim.recoveryOf?{recoveryOf:claim.recoveryOf}:{}),
            ...(early ? {reason:receipt.reason, note:earlyLocalReasons.get(receipt.reason)} : {}),
            ...(diagnostic ? {diagnostic} : {}),
            ...(pin && receipt.state === 'completed' ? {evidence:{...fixedInput,result:receipt.result}} : {}) };
        } catch {
          if (!admitted) throw Error('预检期间状态变化或未确认；未登记新尝试，请检查原工作流，不自动重试。');
          return { attempt:id, state:'local_unconfirmed', note:'本地回执未确认；请核查原尝试，不会自动重跑。' };
        } finally {pending=false;activeLocal.delete(id);}
      }
      if (action !== 'review') throw Error('本地步骤用 project_work_run_local 执行，不生成成员派发回执');
      if (!['accepted','revise','blocked'].includes(args.decision) || ['taskId','taskRevision','unresolved','artifactIndexes'].some(k=>args[k]!==undefined))
        throw Error('本地步骤验收只需尝试编号、决定、理由及适用的逐项证据');
      return transaction(conn => {
        const p = load(conn,scope);
        assertPlanGeneration(p,plan.generation);
        assertIterationRound(p, args.round);
        const s = getStep(p,step.id), a = latest(s);
        if (!a || a.id !== args.attempt || activeLocal.has(a.id)) throw Error('本地步骤未结束或尝试编号错误');
        if (args.decision === 'accepted' && a.localReceipt?.state !== 'completed') throw Error('本地步骤未确认完成，不能验收通过');
        const review = { decision:args.decision, reason:text(args.reason,420,'reason'),
          ...reviewEvidence(s,args,{status:{}, localReceipt:a.localReceipt},roundResult), ...publication,
          ...(roundResult ? {roundResult} : {}) };
        return commitReview(conn, scope, p, s, a, review, args);
      });
    }
    if (action === 'run_local') throw Error('此步骤需要派发给项目成员');
    if (!c.members.has(step.member)) throw Error("成员已离开当前项目");
    if (action === "brief") {
      if (args.compact === true && !canDispatchBrief(ctx))
        throw Error("当前宿主不支持按编号派发，请省略 compact 并使用 conversation_send");
      return transaction((conn) => {
        const p = load(conn, scope);
        assertPlanGeneration(p, plan.generation);
        const s = getStep(p, args.step), last = latest(s);
        assertIterationRound(p, args.round);
        assertIterationActive(p);
        if (waiting(p, s).length) throw Error("前置步骤尚未验收通过");
        if (
          last &&
          (!last.review ||
            last.review.decision === "accepted" ||
            last.taskId !== args.previousTaskId)
        ) {
          if (preparedOnly(last)) return preparedResult(last);
          return {
            state:
              decision(s) ?? (last.taskId ? "dispatched" : "receipt_pending"),
            attempt: last.id,
            taskId: last.taskId,
            note: "已有派发记录，请核对原回执；不自动重发。返工需明确传入上一轮 taskId。",
          };
        }
        if (!last && args.previousTaskId) throw Error("没有可返工的上一轮任务");
        const blocked = last?.review?.decision === 'blocked';
        if (!blocked && args.resolution !== undefined) throw Error('resolution 只用于解除已经核实的阻塞');
        if (!blocked || last.review.block?.scope === 'step') assertOpen(p);
        const resolution = blocked
          ? text(args.resolution,240,'resolution（先核验解除条件，不自动重发）') : undefined;
        const member = c.members.get(s.member);
        checkWriteDuty(s, member, c.projectRoot, p.spec.writeRoot);
        if (s.writePaths?.length && !validWriteDirectory(c.projectRoot, member.cwd, p.spec.writeRoot))
          throw Error("项目根目录或成员工作目录已变化，请重新确认写入范围后登记计划");
        const id = randomUUID();
        let artifactSelection;
        const { available, selected } = handoffArtifacts(p, s, args.artifactSelection);
        const parts = briefParts(scope[2], p, s, id, last, selected);
        const requiredCharacters = parts.base.length - parts.artifactChars;
        const remaining = dispatchLimit - requiredCharacters;
        if (remaining < 0) return {
          state: "handoff_capacity_exceeded",
          note: isStructured(s.criteria) && last?.review
            ? "步骤说明、上一轮证据或完整验收例外超出单条派发容量。请按原验收记录拆分后续工作，核对所需证据和例外。"
            : "步骤说明和完整验收例外已超出单条派发容量。请按原验收记录拆分后续工作，分批交接所需例外。",
          characterLimit: dispatchLimit,
          requiredCharacters,
        };
        const artifactBudget = Math.max(0, remaining - parts.summaries.length * handoffSummaryReserve);
        if (parts.artifactChars > artifactBudget) return {
          state: "handoff_selection_required",
          note: "所选产物超出交接可用容量。请在 artifactSelection 中减少或更换产物。",
          artifactBudget,
          selectedCharacters: parts.artifactChars,
          inputs: [...available].map(([step, artifacts]) => ({
            step,
            artifacts: artifacts.map((a) => ({ index: a.index, label: a.label, characters: artifactLine(a).length + 1,
              selected: selected.get(step).includes(a) })),
          })),
        };
        const message = formatBrief(parts);
        if (args.artifactSelection !== undefined)
          artifactSelection = [...selected].map(([step, artifacts]) => ({ step, artifactIndexes: artifacts.map((artifact) => artifact.index) }));
        const requestKey = !canVerifyDispatch ? undefined : isStructured(s.criteria) && handlers.includes('ashub:collaboration:assignment') ? reportKey(scope[2],id) : id;
        const compact = args.compact === true;
        s.attempts.push({ id, message, dispatchPhase: 'prepared', ...(resolution ? {resolution} : {}), ...(requestKey ? { requestKey } : {}),
          ...(compact ? { compact } : {}), ...(artifactSelection ? { artifactSelection } : {}) });
        save(conn, scope, p);
        if (compact) return { attempt: id };
        briefs.set(briefKey(requestKey, message), {
          scope,
          generation: p.generation,
          step: s.id,
          member: s.member,
          id,
          message,
          requestKey,
        });
        return { attempt: id, send: { id: s.member, message, ...(requestKey ? { requestKey } : {}) } };
      });
    }
    const attempt = latest(step);
    if (!attempt || attempt.id !== args.attempt)
      throw Error("派发尝试已变化，请查看当前记录");
    if (action === "dispatch") {
      if (!attempt.compact || (attempt.requestKey !== attempt.id && attempt.requestKey !== reportKey(scope[2],attempt.id)) || !canDispatchBrief(ctx))
        throw Error("该尝试不支持按编号派发");
      if (attempt.taskId) return { taskId: attempt.taskId };
      const dispatchSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const refresh = async () => {
        const current = await context(dispatchSignal);
        const member = current.members.get(step.member);
        if (current.owner !== c.owner || current.project !== c.project || !member)
          throw Error("项目归属已变化");
        const p = load(storage(), scope);
        assertPlanGeneration(p, plan.generation);
        const s = getStep(p, step.id), a = latest(s);
        if (a?.id !== attempt.id || s.member !== step.member)
          throw Error("派发尝试已变化，请查看当前记录");
        return { p, s, a, member, current };
      };
      // A lost tool result (including cancellation) may still have admitted a task.
      // Recover by exact key before considering a new submission.
      const previous = await lookupReceipt(attempt, undefined, dispatchSignal);
      const { p, s, a, member, current } = await refresh();
      if (previous) return bindReceipt(scope, s, attempt, previous);
      if (a.taskId) return { taskId: a.taskId };
      assertIterationRound(p, args.round);
      assertIterationActive(p);
      assertOpen(p);
      if (a.message !== attempt.message || a.requestKey !== attempt.requestKey || waiting(p, s).length)
        throw Error("派发记录或前置验收已变化");
      checkWriteDuty(s, member, current.projectRoot, p.spec.writeRoot);
      if (s.writePaths?.length && !validWriteDirectory(current.projectRoot, member.cwd, p.spec.writeRoot))
        throw Error("项目根目录或成员工作目录已变化，不能派发原简报");
      const tool = ctx.agent.getTools().find(t => t.name === "conversation_send");
      if (!tool) throw Error("宿主的 conversation_send 不可用");
      // Use the existing named tool pipeline, not tool.execute directly. Suppress
      // nested telemetry so the stored body is not printed back into the turn.
      const send = { id:s.member, message:a.message, requestKey:a.requestKey };
      markDispatchStarted(scope, s.id, a.id);
      const finish = beginWorkDispatch(a.id,!canGuardDispatch);
      try {
        const result = canGuardDispatch ? await ctx.call('ashub:work:guard-dispatch', {
          ...send, signal:dispatchSignal, before:admission=>{
            const live=load(storage(),scope);
            assertPlanGeneration(live,plan.generation);
            const currentStep=getStep(live,s.id), current=latest(currentStep);
            assertIterationRound(live,args.round);
            assertIterationActive(live);
            assertOpen(live);
            const matching = current?.id===a.id && current.requestKey===send.requestKey &&
              !current.taskId && current.message===send.message;
            if (admission.projectId!==c.project || !matching || currentStep.member!==send.id || waiting(live,currentStep).length ||
                retiredStep(currentStep) || admission.memberProfile)
              throw Error('派发尝试、成员能力或前置验收已变化');
            checkWriteDuty(currentStep,{cwd:admission.memberCwd,readOnlyContext:admission.readOnly},admission.projectRoot,live.spec.writeRoot);
            if (currentStep.writePaths?.length && !validWriteDirectory(admission.projectRoot, admission.memberCwd, live.spec.writeRoot))
              throw Error('项目根目录或成员工作目录已变化，不能派发原简报');
          },
        }) : await ctx.call("tool:execute", {
          name: tool.name, tool, id: randomUUID(), signal: dispatchSignal, telemetry: false, args:send,
        });
        dispatchSignal.throwIfAborted();
        if (result?.isError || result?.exitCode !== 0)
          throw Error("宿主未确认派发，请用 project_work_link 核对回执后再决定是否重试原尝试");
        const sent = JSON.parse(result.content);
        const taskId = text(sent.taskId, 160, "taskId");
        const receipt = await lookupReceipt(attempt, undefined, dispatchSignal);
        await refresh();
        if (!receipt) throw Error("未查到派发回执，请用 project_work_link 核对");
        return bindReceipt(scope, step, attempt, receipt, taskId);
      } finally { finish(); }
    }
    if (action === "link") {
      const taskId = args.taskId === undefined ? undefined : text(args.taskId, 160, "taskId");
      const linkedResult = boundId => {
        if (taskId && boundId !== taskId) throw Error("派发尝试已绑定其他回执");
        return { taskId: boundId };
      };
      if (attempt.taskId) return linkedResult(attempt.taskId);
      if (!canVerifyDispatch) throw Error("宿主暂不支持验证派发回执，请升级后补登记");
      if (!taskId && !attempt.requestKey) throw Error("旧派发需要提供原始 taskId");
      const receipt = await lookupReceipt(attempt, taskId, signal);
      signal?.throwIfAborted();
      const current = await context(signal);
      if (current.owner !== c.owner || current.project !== c.project || !current.members.has(step.member))
        throw Error("项目归属已变化");
      if (!receipt) {
        // A concurrent dispatch may have started or bound a receipt during either await.
        const live = load(storage(), scope);
        assertPlanGeneration(live, plan.generation);
        const liveStep = getStep(live, step.id), last = latest(liveStep);
        if (last?.id !== attempt.id || liveStep.member !== step.member)
          throw Error("派发尝试已变化，请查看当前记录");
        if (last.taskId) return linkedResult(last.taskId);
        if (preparedOnly(last)) return preparedResult(last);
        return { state: "receipt_pending", note: "未查到已受理回执，请核对原始发送；未自动重发。" };
      }
      return bindReceipt(scope, step, attempt, receipt, taskId);
    }
    const taskId = text(args.taskId, 160, "taskId");
    if (action === "review" && attempt.taskId !== taskId)
      throw Error("仅能验收本步骤已登记的回执");
    const host = await hostTask(taskId, step.member, c, signal);
    const current = await context(signal);
    if (
      current.owner !== c.owner ||
      current.project !== c.project ||
      !current.members.has(step.member)
    )
      throw Error("项目归属已变化");
    if (
      !["accepted", "revise", "blocked"].includes(args.decision) ||
      !host.status.terminal
    )
      throw Error("须在任务结束后选择有效的验收决定");
    if (args.decision === "accepted" && host.status.state !== "completed")
      throw Error("失败、中断或取消的任务不能验收通过");
    if (publication.block?.scope === 'step' && (host.status.state !== 'completed' || host.status.receiptPersisted === false))
      throw Error('任务未确认完成，不能按局部阻塞继续自动接续');
    if (host.status.receiptPersisted === false)
      throw Error('宿主尚未持久确认完成回执，不能验收通过或登记返工、阻塞；请核对原回执');
    const coreReview = {
      decision: args.decision,
      reason: text(args.reason, 420, "reason"), ...publication,
    };
    return transaction((conn) => {
      const p = load(conn, scope);
      assertPlanGeneration(p,plan.generation);
      const a = latest(getStep(p, step.id));
      assertIterationRound(p, args.round);
      if (a?.id !== args.attempt || a.taskId !== taskId)
        throw Error("任务已变化，请重新核对");
      const revisionMatches=Number.isSafeInteger(args.taskRevision) && args.taskRevision>=0 && args.taskRevision===host.status.revision;
      // An explicit version from a compact evidence view must be honored even
      // for simple criteria. Older callers can still omit it for legacy reviews.
      if ((publication.result || args.taskRevision!==undefined) && !revisionMatches)
        throw Error(`${publication.result?'登记成员结论索引':'登记验收'}需要实际核对的 taskRevision，请重新查询交付版本后验收`);
      // Historical reviews remain immutable even if their evidence predates this format.
      if (a.review && JSON.stringify(a.review) === JSON.stringify(coreReview) &&
        args.checks === undefined && args.unresolved === undefined && args.artifactIndexes === undefined)
        return reviewResult(p, step.id, a, args);
      if (isStructured(step.criteria) &&
        (!Number.isSafeInteger(args.taskRevision) || args.taskRevision < 0 || args.taskRevision !== host.status.revision))
        throw Error("结构化验收需要实际核对的 taskRevision，请重新查询交付版本后验收");
      const review = { ...coreReview, ...reviewEvidence(step, args, host, roundResult), ...(roundResult ? { roundResult } : {}) };
      return commitReview(conn, scope, p, step, a, review, args, host.result?.delivery);
    });
  };
}
