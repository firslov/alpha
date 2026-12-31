import { lang } from '../i18n.js';

// The line is part of the current activity disclosure, not a second plan.
// No tool arguments, names supplied by the model, or result prose are displayed.
const stages = {
  conversation_send_batch: ['批量发送', 'Batch send'],
  project_work_plan: ['登记计划', 'Plan'], project_work_status: ['核对进度', 'Status'],
  project_work_brief: ['准备派发', 'Brief'], project_work_dispatch: ['派发', 'Dispatch'],
  project_work_link: ['核对回执', 'Receipt'], project_work_run_local: ['本地执行', 'Local step'],
  project_work_review: ['验收', 'Review'], workflow_python: ['Python', 'Python'],
  workflow_debug: ['调试', 'Debug']
};
const phases = {scan: ['排查', 'Scan'], verify: ['核验', 'Verify'], fix: ['修复', 'Fix'], test: ['测试', 'Test']};
const decisions = {accepted: ['步骤已验收', 'Step accepted'], revise: ['需返工', 'Revision requested'], blocked: ['已阻塞', 'Blocked']};

// Only the batch suffix is unattempted. A blocked step or busy recipient
// already has an individual result; direct-send 'accepted' is not a review.
function batchReceipt(result, direct) {
  const { results, notAttempted } = result ?? {};
  if (!Array.isArray(results) || !results.length || !Array.isArray(notAttempted)) return;
  const size = results.length + notAttempted.length;
  if (size < 2 || size > 12) return;
  const ids = results.map(row => direct ? row?.id : row?.step).concat(notAttempted);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== size) return;
  let sent = 0, pending = 0, prepared = 0, idle = 0, busy = 0, prior = 0;
  for (const {state, taskId} of results) {
    if (state === (direct ? 'accepted' : 'dispatched')) {
      if (typeof taskId !== 'string' || !taskId.trim()) return;
      sent++;
    } else if (state === 'receipt_pending') pending++;
    else if (!direct && state === 'prepared' && !taskId) prepared++;
    else if (state === 'not_started') idle++;
    else if (direct && state === 'busy') busy++;
    else if (!direct && typeof taskId === 'string' && taskId && Object.hasOwn(decisions, state)) prior++;
    else if (!direct && (state === 'handoff_selection_required' || state === 'handoff_capacity_exceeded')) idle++;
    else return;
  }
  const zh = [`已派发 ${sent}`, `回执待核 ${pending}`, `未尝试 ${notAttempted.length}`];
  const en = [`${sent} dispatched`, `${pending} pending receipt`, `${notAttempted.length} not attempted`];
  if (prepared) { zh.push(`已准备未派发 ${prepared}`); en.push(`${prepared} prepared`); }
  if (idle) { zh.push(`未启动 ${idle}`); en.push(`${idle} not started`); }
  if (busy) { zh.push(`忙碌 ${busy}`); en.push(`${busy} busy`); }
  if (prior) { zh.push(`已有决定 ${prior}`); en.push(`${prior} previously reviewed`); }
  return [zh.join(' · '), en.join(' · ')];
}

// Read only the returned workflow snapshot or compact review decision. A
// dispatched step or a completed member task is not an accepted step.
function receipt(name, raw) {
  const dispatch = name === 'project_work_dispatch' || name === 'project_work_link';
  if ((!dispatch && !['project_work_plan', 'project_work_status', 'project_work_review', 'conversation_send_batch'].includes(name))
      || typeof raw !== 'string' || raw.length > 220000) return;
  let result;
  try { result = JSON.parse(raw); } catch { return; }
  if (dispatch && result && typeof result === 'object' && !('results' in result) && !('notAttempted' in result)) {
    if (result.state === 'receipt_pending') return ['回执待核', 'Pending receipt'];
    if (result.state === 'prepared' && !result.taskId) return ['已准备未派发', 'Prepared, not dispatched'];
  }
  if (name === 'project_work_link') return;
  if (dispatch || name === 'conversation_send_batch') return batchReceipt(result, name === 'conversation_send_batch');
  const steps = result?.steps;
  if (Array.isArray(steps) && steps.length && steps.length <= 12 &&
      steps.every(s => typeof s?.id === 'string' && s.id && typeof s.state === 'string') &&
      new Set(steps.map(s => s.id)).size === steps.length) {
    const count = state => steps.filter(s => s.state === state).length;
    const accepted = `${count('accepted')}/${steps.length}`, dispatched = count('dispatched');
    return [`已验收 ${accepted}` + (dispatched ? ` · 已派发 ${dispatched}` : ''),
      `${accepted} accepted` + (dispatched ? ` · ${dispatched} dispatched` : '')];
  }
  if (name === 'project_work_review' && typeof result?.step === 'string' &&
      typeof result.decision === 'string' && Object.hasOwn(decisions, result.decision)) return decisions[result.decision];
}

const renderers = new WeakMap();
document.addEventListener('langchange', () => {
  for (const line of document.querySelectorAll('.auto-progress')) renderers.get(line)?.();
});

export function createTurnProgress() {
  const calls = new Map();
  let line, box, workflow, returned = 0, issues = 0;
  function render() {
    if (!box || (!workflow && calls.size < 3)) {
      line?.remove();
      return;
    }
    if (!line) {
      line = document.createElement('span');
      line.className = 'auto-progress';
      line.setAttribute('role', 'status');
      renderers.set(line, render);
    }
    const head = box.querySelector('.execution-activity-head');
    if (!head) { line.remove(); return; }
    if (line.parentNode !== head) head.insertBefore(line, head.querySelector('.execution-activity-count'));
    line.dataset.workflow = workflow ? 'true' : 'false';
    const zh = lang.value === 'zh', i = zh ? 0 : 1;
    const parts = [];
    if (workflow) {
      if (workflow.name !== 'conversation_send_batch') parts.push(zh ? '工作流' : 'Workflow');
      parts.push(stages[workflow.name][i]);
      if (workflow.detail) parts.push(workflow.detail[i]);
      else if (workflow.ended) parts.push(workflow.issue ? (zh ? '调用异常' : 'Call issue') : (zh ? '调用已返回' : 'Call returned'));
    } else {
      parts.push(zh ? `已返回 ${returned} 次` : `${returned} returned`);
      const pending = calls.size - returned;
      if (pending) parts.push(zh ? `${pending} 次待返回` : `${pending} pending`);
      if (issues) parts.push(zh ? `${issues} 次异常` : `${issues} issue${issues === 1 ? '' : 's'}`);
    }
    const text = parts.join(' · ');
    if (line.textContent !== text) line.textContent = text;
  }
  return {
    start(row, p) {
      const id = p?.toolCallId;
      if (typeof id !== 'string' || !id) return;
      const prior = calls.get(id);
      if (prior) {
        // The live-output owner moves to the latest row on a repeated start.
        if (!prior.ended && prior.name === p.name) prior.row = row;
        return;
      }
      const call = {name:p.name, row, ended:false};
      calls.set(id, call);
      if (typeof p.name === 'string' && Object.hasOwn(stages, p.name)) workflow = call;
      else if (workflow?.ended) workflow = null; // Don't carry a receipt over to unrelated work.
      box = row.closest('.execution-activity');
      render();
    },
    chunk(p) {
      if (workflow?.name !== 'workflow_debug' || workflow.ended || calls.get(p?.toolCallId) !== workflow) return;
      const match = typeof p.chunk === 'string' && /^Round ([1-3]): (scan|verify|fix|test)\n?$/.exec(p.chunk);
      if (!match) return;
      const [, round, phase] = match;
      workflow.detail = [`第 ${round} 轮 · ${phases[phase][0]}`, `Round ${round} · ${phases[phase][1]}`];
      render();
    },
    end(row, p, outcome) {
      const call = calls.get(p?.toolCallId);
      if (!call || call.ended || call.row !== row) return;
      call.ended = true;
      returned++;
      call.issue = outcome !== 'ended';
      if (call.issue) issues++;
      if (call === workflow) workflow.detail = call.issue ? null : receipt(call.name, p.rawOutput);
      render();
    },
    remove() { line?.remove(); }
  };
}
