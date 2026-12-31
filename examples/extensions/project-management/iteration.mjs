// Optional, bounded rounds on the existing project work ledger. A round is
// settled only by the designated structured review, never by a model turn.
export const defaultMaxRounds = 8;
export const maxAttemptsPerRound = 3;
const latest = s => s.attempts.at(-1);

export function normalizeIteration(input, steps, structured) {
  if (steps.some(s => s.executor && structured(s.criteria) && s.id !== input?.reviewStep))
    throw Error('结构化本地验收仅用于迭代结算步骤');
  if (input === undefined) return undefined;
  const maxRounds = input?.maxRounds === undefined ? defaultMaxRounds : input.maxRounds;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['reviewStep','maxRounds','confirmations'].includes(k)) ||
      !Number.isSafeInteger(maxRounds) || maxRounds < 1 ||
      !Number.isSafeInteger(input.confirmations) || input.confirmations < 1 || input.confirmations > maxRounds)
    throw Error('迭代轮次上限和连续达标次数须为正安全整数，连续达标次数不得超过轮次上限');
  const review = steps.find(s => s.id === input.reviewStep);
  if (!review || !structured(review.criteria) ||
      (review.executor && (review.executor.kind !== 'subagent' || review.executor.agent !== 'reviewer')))
    throw Error('迭代结算步骤须由普通成员或本地 reviewer 子代理提供结构化验证');
  const depends = new Set();
  const visit = s => {
    for (const id of s.dependsOn) if (!depends.has(id)) {
      depends.add(id); visit(steps.find(p => p.id === id));
    }
  };
  visit(review);
  if (depends.size !== steps.length - 1) throw Error('迭代结算步骤须直接或间接依赖其他全部步骤');
  return { reviewStep: review.id, maxRounds, confirmations: input.confirmations };
}

export function normalizeRoundResult(plan, step, decision, input) {
  const closesRound = plan.spec.iteration?.reviewStep === step.id && decision === 'accepted';
  if (!closesRound) {
    if (input !== undefined) throw Error('只有结构化结算步骤通过验收时才能记录轮次结果');
    return;
  }
  return roundResult(input);
}

export function roundResult(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !['met','progress','stalled'].includes(input.outcome) ||
      Object.keys(input).some(k => !['outcome','progressKey'].includes(k)))
    throw Error('请提交可核对的轮次结果：met、progress 或 stalled');
  if (input.outcome === 'progress') {
    if (typeof input.progressKey !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(input.progressKey))
      throw Error('有效进展需要可重复识别的证据编号 progressKey');
    return { outcome: input.outcome, progressKey: input.progressKey };
  }
  if (input.progressKey !== undefined) throw Error('仅 progress 可以提供证据编号 progressKey');
  return { outcome: input.outcome };
}

export function currentRound(plan) { return plan.iteration?.round; }
function exhaustedStep(plan) {
  return plan.steps.find(s => s.attempts.length >= maxAttemptsPerRound &&
    (['revise','blocked'].includes(latest(s)?.review?.decision) || (!latest(s)?.review && latest(s)?.localReceipt?.state === 'not_started')));
}
export const planClosure = plan => ['stopped','superseded'].includes(plan.closure?.state) ? plan.closure : undefined;
export function iterationTerminal(plan) {
  if (!plan.iteration) return undefined;
  if (plan.iteration.state !== 'active') return plan.iteration.state;
  if (planClosure(plan)) return plan.closure.state;
  if (exhaustedStep(plan)) return 'limited';
}
// Automation/authorization state is separate: a paused grant does not end a plan.
export const planEndState = plan => plan.iteration ? iterationTerminal(plan) :
  planClosure(plan)?.state ?? (plan.steps.every(s => latest(s)?.review?.decision === 'accepted') ? 'completed' : undefined);
// Derive the stop reason from the original receipts, including on old ledgers.
// A prepared/running third attempt still has a chance to succeed.
export function iterationLimit(plan) {
  if (iterationTerminal(plan) !== 'limited') return undefined;
  const s = exhaustedStep(plan);
  return s ? {kind:'attempts',step:s.id,used:s.attempts.length,max:maxAttemptsPerRound}
    : {kind:'rounds',used:plan.iteration.history.length,max:plan.spec.iteration.maxRounds};
}
export function assertIterationRound(plan, round) {
  if (plan.iteration && round !== currentRound(plan)) throw Error('任务轮次已变化，请查看当前状态');
}
export function assertIterationActive(plan) {
  if (planClosure(plan)) throw Error('本工作流已停止或被接替，不会再执行');
  const state = iterationTerminal(plan);
  if (!state) return;
  const limit = iterationLimit(plan);
  if (limit?.kind === 'attempts') throw Error(`第 ${currentRound(plan)} 轮步骤 ${limit.step} 尝试次数达到上限（${limit.used}/${limit.max}），已结算 ${plan.iteration.history.length}/${plan.spec.iteration.maxRounds} 轮，不再派发`);
  if (limit) throw Error(`达到轮次上限，已结算 ${limit.used}/${limit.max} 轮，不再派发`);
  throw Error('本迭代计划已结束，不会再派发');
}

// A correction within a round cannot inherit confirmations from before the
// failure. Inspect every attempt, including retries on a reopened old ledger.
export function iterationStreak(plan) {
  const { state, streak } = plan.iteration;
  if (state !== 'active' || !streak) return streak;
  const interrupted = plan.steps.some(s => s.attempts.some(a =>
    ['revise', 'blocked'].includes(a.review?.decision) ||
    (a.localReceipt && a.localReceipt.state !== 'completed')));
  return interrupted ? 0 : streak;
}

export function settleRound(plan, review, attempt) {
  if (!review.roundResult) return;
  const policy = plan.spec.iteration, iteration = plan.iteration;
  if (iterationTerminal(plan) || plan.steps.some(s => latest(s)?.review?.decision !== 'accepted'))
    throw Error('当前轮次仍有未验收的步骤');
  const { outcome, progressKey } = review.roundResult;
  const repeated = progressKey !== undefined && iteration.history.some(r => r.progressKey === progressKey);
  iteration.streak = outcome === 'met' ? iterationStreak(plan) + 1 : 0;
  const state = iteration.streak >= policy.confirmations ? 'completed' :
    (outcome === 'stalled' || repeated) ? 'stalled' :
    iteration.round >= policy.maxRounds ? 'limited' : 'active';
  iteration.history.push({ round: iteration.round, outcome, ...(progressKey ? { progressKey } : {}),
    ...(repeated ? { repeated: true } : {}), reason: review.reason, attempt: attempt.id,
    verified: plan.steps.map(s => {
      const a = latest(s);
      return { step:s.id, attempt:a.id, ...(a.taskId ? {taskId:a.taskId} : {}),
        ...(a.review.taskRevision !== undefined ? {taskRevision:a.review.taskRevision} : {}) };
    }) });
  iteration.state = state;
  if (state === 'active') {
    const closed = { round: iteration.round, steps: plan.steps };
    iteration.round++;
    iteration.openedAt = attempt.reviewedAt;
    plan.steps = plan.spec.steps.map(s => ({ ...s, attempts: [] }));
    return closed;
  }
}

export function iterationView(plan) {
  if (!plan.iteration) return undefined;
  const { round, history } = plan.iteration;
  const streak = iterationStreak(plan);
  const limit = iterationLimit(plan);
  // Only bound the status projection; full rounds remain available by step and round.
  const recent = history.slice(-12);
  return { round, streak, history:recent, ...(recent.length < history.length ? { omittedRounds: history.length - recent.length } : {}), settledRounds:history.length, ...plan.spec.iteration, state: iterationTerminal(plan) ?? 'active', ...(limit ? {limit} : {}) };
}
