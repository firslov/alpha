import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizePlan, recordPlan, ensurePlanTables, isUnguardedWorkDispatching, isWorkDispatching, isWorkLocalRunning, stopWorkLocal, recordDispatchTask, validWriteDirectory, verifiedDispatchTask, writeDutyConflict } from './work.mjs';
import { currentRound, defaultMaxRounds, iterationLimit, iterationStreak, iterationTerminal, iterationView, planClosure, planEndState as endState } from './iteration.mjs';

function eligibleCoordinator(s) {
  return s.kind==='agent'&&!s.readOnlyContext&&!s.projectWorker&&s.projectAccess!=='read-only'&&!s.backendUnavailable;
}
function availableWorkflowMember(member) {
  if (member.backendUnavailable) return false;
  if (member.projectTaskProfile === 'inline-review') return member.projectWorker === true && member.projectTaskAuthorized === true;
  return !member.projectWorker && !member.readOnlyContext && (!member.kind || member.kind === 'agent');
}

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const terminal = x => ['completed','failed','cancelled','interrupted'].includes(x);
const action = (id,label,values={}) => ({id,label,values});
const wording = locale => (zh,en) => locale==='en'?en:zh;
const pageSize = 100;
function projectViewPosition(key) {
  if (key===undefined || key==='auto') return { page:0, history:null };
  const match=/^(current|ended)-(0|[1-9]\d{0,8})$/.exec(key);
  if(!match)throw Error('无效的工作流视图');
  return {page:Number(match[2]),history:match[1]==='ended'};
}
function limitReason(iteration,locale) {
  const cap=iteration.limit, t=wording(locale);
  if(cap?.kind==='attempts') {
    const reason=t(`${cap.step} 步骤已用尽 ${cap.max} 次尝试`,`${cap.step} used all ${cap.max} attempts`);
    return roundLabel(iteration.round,locale,reason);
  }
  if(cap?.kind==='rounds'&&count(cap.used))return t(`已结算 ${cap.used}/${cap.max} 轮，已达轮次上限`, `${cap.used} of ${cap.max} rounds settled · limit reached`);
  return stateLabel('limited',locale);
}
const count = n => Number.isSafeInteger(n) && n >= 0;
const hasRound = n => count(n) && n > 0;
const roundLabel = (round,locale,reason) => !hasRound(round)?reason:
  wording(locale)(`第 ${round} 轮 · ${reason}`,`Round ${round} · ${reason}`);
// Old ledger rows can lack round history. Do not substitute the round number,
// the attempt count, or zero for an absent record of settled rounds.
function displayIteration(plan) {
  if (!plan.iteration) return;
  const { round, history } = plan.iteration;
  const streak = iterationStreak(plan);
  const { maxRounds, confirmations } = plan.spec?.iteration ?? {};
  // Derive an attempt cap even on legacy rows; never use the substitute history as a count.
  const limit = count(maxRounds)?iterationLimit({...plan,iteration:{...plan.iteration,history:[]}}):undefined;
  const state = iterationTerminal(plan);
  const settlesCurrent = state==='completed'||state==='stalled'||(state==='limited'&&limit?.kind!=='attempts');
  const rows = Array.isArray(history)?history:[];
  const recorded = Array.isArray(history)&&hasRound(round)&&
    rows.length===(settlesCurrent?round:round-1)&&(!count(maxRounds)||rows.length<=maxRounds)&&
    rows.every((row,i)=>row?.round===i+1&&['met','progress','stalled'].includes(row.outcome));
  const settledRounds = recorded?rows.length:undefined;
  return { round, streak, maxRounds, confirmations, history:rows, settledRounds,
    limit:limit?.kind==='rounds'?{...limit,used:settledRounds}:limit };
}
function roundSummary(i,ended,locale,failed=false) {
  // Mirror live status without changing stored confirmations before review.
  const t=wording(locale), streak=failed&&!ended?0:i.streak;
  return [!ended&&hasRound(i.round)&&t(`第 ${i.round} 轮`,`Round ${i.round}`),
    count(i.settledRounds)&&t(`实际结算 ${i.settledRounds} 轮`,`${i.settledRounds} ${i.settledRounds===1?'round':'rounds'} settled`),
    count(i.maxRounds)&&t(`上限 ${i.maxRounds} 轮`,`Round limit: ${i.maxRounds}`),
    count(streak)&&count(i.confirmations)&&t(`连续达标 ${streak}/${i.confirmations}`,`${streak}/${i.confirmations} consecutive passes`),
  ].filter(Boolean).join(' · ');
}
const endLabel = (outcome,i,locale) => outcome==='completed' && count(i?.streak)
  ? (locale==='en'?`Completed · ${i.streak} consecutive ${i.streak===1?'pass':'passes'}`:`已完成 · 连续 ${i.streak} 轮达标`)
  : outcome==='superseded' ? (locale==='en'?'Replaced':'已被接替') : outcome==='stopped' ? (locale==='en'?'Stopped':'已停止') : undefined;
const stopWarning = (count,locale) => count ? (locale==='en'
  ? `${count} earlier actions could not be confirmed stopped. No further steps will dispatch.`
  : `有 ${count} 项已提交工作未能确认中断；此计划不会继续派发。`) : null;
const enabledFirst = (a,b) => Number(!!b?.enabled)-Number(!!a?.enabled);
const labels = {off:'自动接续未开启',unknown:'接续状态暂不可用',waiting:'等待成员交付',ready:'待协调验收',queued:'等待协调者空闲',running:'正在协调处理',
  dispatching:'正在派发',prepared:'简报已准备，待派发',paused:'已暂停',blocked:'自动接续已暂停',completed:'已完成',
  stalled:'无进展，已暂停',limited:'已达上限，目标未达成',error:'接续异常，已暂停'};
const enLabels = {off:'Auto-continue is off',unknown:'Auto-continue status unavailable',waiting:'Awaiting a member delivery',ready:'Awaiting coordinator review',
  queued:'Waiting for coordinator',running:'Coordinator is working',dispatching:'Dispatching',prepared:'Brief ready to dispatch',paused:'Paused',
  blocked:'Auto-continue paused',completed:'Completed',stalled:'Paused · no progress',limited:'Limit reached · goal not met',error:'Paused · continuation error'};
const stateLabel = (state,locale) => (locale==='en'?enLabels[state]:labels[state])??state;
// A historical stop does not describe an actionable plan's current outcome.
const liveState = record => !record?'off':['completed','limited'].includes(record.state)?'paused':record.state;
// Completion without a structured member delivery can still be independently
// reviewed (for example, against a normal text reply); it is not acceptance.
const reviewable = task => task?.state==='completed'&&task.receiptPersisted!==false;
function continuationStatus(record,outcome,locale) {
  const t=wording(locale);
  if(!record)return t('未开启','Off');
  if(record.state==='unknown')return t('状态暂不可用','Unavailable');
  if(!record.enabled)return outcome?t('已停止','Stopped'):t('已暂停','Paused');
  const on=t('已开启','On');
  return ['queued','running'].includes(record.state)?`${on} · ${stateLabel(record.state,locale)}`:on;
}
function taskStatus(w, progress, localSteps, locale) {
  // Ended rows use the durable outcome instead of inspecting live tasks.
  const t=wording(locale);
  if(!w.membersValid||!w.writeScopeValid)return t('工作范围待核对','Scope needs review');
  if(progress.problem?.kind==='blocked')return progress.problem.status;
  if(progress.dispatching)return stateLabel('dispatching',locale);
  if(progress.running)return t('成员正在执行','Member working');
  if(progress.queued)return t('成员任务排队中','Member task queued');
  if(progress.review?.some(s=>s.reviewable))return stateLabel('ready',locale);
  if(progress.review?.length)return t('任务结果待核对','Task result needs review');
  if(progress.ready.length)return t('待派发','Ready to dispatch');
  if(progress.prepared)return stateLabel('prepared',locale);
  return progress.problem?.status??localSteps[0]?.status??t('当前计划','Current workflow');
}

function stepSummary(progress, fact, status, locale) {
  if(!progress)return null;
  const t=wording(locale);
  const running=progress.memberSteps?.filter(s=>s.taskState==='running'&&!fact?.approvalSteps?.has(s.id)).length??0;
  const queued=progress.memberSteps?.filter(s=>s.taskState==='queued').length??0;
  const review=progress.review.filter(s=>s.reviewable).length;
  const check=progress.review.length-review;
  const ready=progress.ready.length;
  const items=[
    [running,t('成员正在执行','Member working'),t(`${running} 项成员正在执行`,`${running} member ${running===1?'task':'tasks'} running`)],
    [queued,t('成员任务排队中','Member task queued'),t(`${queued} 项成员任务排队中`,`${queued} member ${queued===1?'task':'tasks'} queued`)],
    [review,stateLabel('ready',locale),t(`${review} 项待协调验收`,`${review} awaiting coordinator review`)],
    [check,t('任务结果待核对','Task result needs review'),t(`${check} 项任务结果待核对`,`${check} task ${check===1?'result':'results'} to check`)],
    [ready,t('待派发','Ready to dispatch'),t(`${ready} 项待派发`,`${ready} ready to dispatch`)],
  ].filter(([n])=>n);
  // A lone fact is already visible as the headline; parallel work needs its
  // own compact summary even if a request or the coordinator takes priority.
  if(items.length===1&&items[0][0]===1&&items[0][1]===status)return null;
  return items.map(([, ,label])=>label).join(' · ')||null;
}
// An absent receipt alone cannot distinguish an active request from an
// interrupted attempt. Only the exact in-memory attempt can establish liveness.
const localStatuses = {
  ready:['本地步骤待手动执行','由用户明确请求后，在协调对话中运行。'],
  unconfirmed:['本地执行未确认','在协调对话中核查原尝试，不要重跑。'],
  completed:['本地步骤待验收','在协调对话中核查结果并按尝试编号验收。'],
  not_started:['本地步骤未开始','可在协调对话中由用户明确请求重试，仍需原有审批。'],
  denied:['本地执行审批未通过','核查原审批；不要重跑此尝试。'],
  unavailable:['本地执行不可用','在协调对话中检查宿主能力与项目配置。'],
  cancelled:['本地执行已取消','核查原尝试与可能的部分结果，不要重跑。'],
  failed:['本地执行失败','在协调对话中检查失败回执和可能的部分结果，不要重跑。'],
  timed_out:['本地执行超时','在协调对话中核查超时回执和可能的部分结果，不要重跑此尝试。'],
  revise:['本地步骤需返工','查看验收意见，在协调对话中确认后续安排。'],
  blocked:['本地步骤待决定','查看验收意见，在协调对话中确认如何解除阻塞。'],
};
const enLocalStatuses = {
  ready:['Local step is ready','Run it in the coordinating conversation only after the user requests it.'],
  unconfirmed:['Local run not confirmed','Check the original attempt; do not rerun it.'],
  completed:['Local step awaiting review','Check the result by attempt in the coordinating conversation.'],
  not_started:['Local step did not start','An explicit user request and the original approvals are required to retry.'],
  denied:['Local approval denied','Review the original decision; do not rerun the attempt.'],
  unavailable:['Local execution unavailable','Check host capabilities and project configuration.'],
  cancelled:['Local run cancelled','Check the original attempt and any partial results; do not rerun it.'],
  failed:['Local run failed','Check the failure receipt and any partial results; do not rerun it.'],
  timed_out:['Local run timed out','Check the timeout receipt and any partial results; do not rerun it.'],
  revise:['Local step needs revision','Check the review notes and agree on the next step.'],
  blocked:['Local step needs a decision','Check the review notes in the coordinating conversation.'],
};
function localProgress(plan,locale,approvalSteps) {
  const copy=locale==='en'?enLocalStatuses:localStatuses, t=wording(locale);
  return plan.steps.flatMap(step=>{
    if(!step.executor||!step.dependsOn.every(id=>plan.steps.find(s=>s.id===id)?.attempts.at(-1)?.review?.decision==='accepted'))return [];
    const attempt=step.attempts.at(-1), decision=attempt?.review?.decision;
    if(decision==='accepted')return [];
    if(attempt&&!attempt.review&&!attempt.localReceipt&&isWorkLocalRunning(attempt.id)) {
      const hint=approvalSteps?.has(step.id)
        ? t('请打开原审批请求核对。','Open the original approval request to review it.')
        : t('请等待宿主返回结果，不要重复运行。','Wait for the host to respond. Do not rerun this step.');
      return [{status:`${t('本地请求处理中','Local step in progress')} · ${step.id}`,hint}];
    }
    const state=decision??(!attempt?'ready':attempt.localReceipt?.state);
    const [status,hint]=Object.hasOwn(copy,state)?copy[state]:copy.unconfirmed;
    return [{status:`${status} · ${step.id}`,hint}];
  });
}
export class Continuation {
  constructor(services,{now=Date.now,delay=10000}={}) {
    this.s=services;this.now=now;this.delay=delay;this.stopped=false;this.fault=null;this.reviewInFlight=null;
    fs.mkdirSync(services.dataDirectory,{recursive:true,mode:0o700});
    this.db=new DatabaseSync(path.join(services.dataDirectory,'work.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS continuation (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, attempt TEXT NOT NULL)');
    ensurePlanTables(this.db);
    // Keep a one-way claim even if the child is later removed from the board.
    this.db.exec('CREATE TABLE IF NOT EXISTS review_cycle_claims (source TEXT PRIMARY KEY)');
    this.cycleConfirmations=new Map();
    // Observe work changes only (including writes from older plugin connections).
    // Continuation checkpoints and receipts must not invalidate work projections.
    this.db.exec(`CREATE TABLE IF NOT EXISTS work_poll_revision (id INTEGER PRIMARY KEY, content INTEGER NOT NULL, membership INTEGER NOT NULL);
      INSERT OR IGNORE INTO work_poll_revision VALUES(1,0,0);
      CREATE TRIGGER IF NOT EXISTS work_poll_insert AFTER INSERT ON work BEGIN
        UPDATE work_poll_revision SET content=content+1,membership=membership+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS work_poll_delete AFTER DELETE ON work BEGIN
        UPDATE work_poll_revision SET content=content+1,membership=membership+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS work_poll_update AFTER UPDATE ON work WHEN old.data<>new.data OR old.project<>new.project OR old.owner<>new.owner OR old.name<>new.name BEGIN
        UPDATE work_poll_revision SET content=content+1,
          membership=membership+(old.project<>new.project OR old.owner<>new.owner OR old.name<>new.name) WHERE id=1; END;`);
  }
  records(monitoredOnly=false) {
    const filter=monitoredOnly?" WHERE json_extract(data,'$.retired') IS NOT 1 OR json_extract(data,'$.enabled')=1":'';
    return this.db.prepare('SELECT data FROM continuation'+filter).all().map(r=>JSON.parse(r.data));
  }
  save(r) { this.db.prepare('INSERT INTO continuation VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data<>excluded.data').run(r.id,JSON.stringify(r)); }
  visibleContinuation(r) {
    if(!r?.enabled)return r;
    try {
      const grant=this.s.messages.authorization(r.grantId);
      return !grant||grant.revoked?{...r,enabled:false,state:'paused'}:r;
    } catch {return {...r,enabled:false,state:'unknown'};}
  }
  row(row) {return {...row,id:hash([row.project,row.owner,row.name]),plan:JSON.parse(row.data)};}
  ledgerRows() {
    const {content}=this.db.prepare('SELECT content FROM work_poll_revision WHERE id=1').get();
    if(!this.db.isTransaction&&this.ledger?.content===content)return this.ledger;
    // SQL screens out both unstarted and reviewed history before deserializing.
    // endState remains the authority for iteration attempt caps.
    const started=this.db.prepare(`SELECT project,owner,name,data FROM work AS w
      WHERE coalesce(json_extract(w.data,'$.iteration.state'),'active')='active'
      AND EXISTS (SELECT 1 FROM json_each(w.data,'$.steps') AS s
        WHERE json_type(s.value,'$.attempts[#-1]')='object' AND json_extract(s.value,'$.attempts[#-1].review') IS NULL)
      ORDER BY rowid DESC`).all().map(row=>this.row(row)).filter(w=>!endState(w.plan));
    const ledger={content,started};
    if(!this.db.isTransaction)this.ledger=ledger;
    return ledger;
  }
  trackedRows(tracked) {
    if(!tracked.size)return [];
    const {membership}=this.db.prepare('SELECT membership FROM work_poll_revision WHERE id=1').get();
    if(this.catalog?.membership!==membership) {
      const scopes=new Map(this.db.prepare('SELECT project,owner,name FROM work').all().map(r=>
        [hash([r.project,r.owner,r.name]),[r.project,r.owner,r.name]]));
      this.catalog={membership,scopes};
    }
    const get=this.db.prepare('SELECT project,owner,name,data FROM work WHERE project=? AND owner=? AND name=?');
    return [...tracked].flatMap(id=>{const scope=this.catalog.scopes.get(id),row=scope&&get.get(...scope);return row?[this.row(row)]:[];});
  }
  works(include,snapshot=this.s.host.snapshot(),rows=this.db.prepare('SELECT project,owner,name,data FROM work ORDER BY rowid DESC').all()) {
    const groups=new Map(snapshot.projects.map(p=>[p.id,p])), sessions=new Map(snapshot.sessions.map(s=>[s.instanceId,s]));
    return rows.flatMap(row=>{
      const project=groups.get(row.project),owner=sessions.get(row.owner);
      if(!project?.sessionIds.includes(row.owner)||!owner||owner.kind!=='agent'||owner.readOnlyContext||owner.projectWorker)return [];
      const id=row.id??hash([row.project,row.owner,row.name]);
      if(include&&!include(id,row.project))return [];
      const plan=row.plan??JSON.parse(row.data);
      const membersValid=plan.steps.every(s=>{
        if(s.executor)return true;
        const member=sessions.get(s.member);
        return project.sessionIds.includes(s.member)&&member&&availableWorkflowMember(member)&&
          (s.mode!=='inline-review'||member.projectTaskProfile==='inline-review')&&
          (!plan.iteration||(s.mode==='inline-review')===(member.projectTaskProfile==='inline-review'));
      });
      const writeScopeValid=plan.steps.every(s=>s.attempts.at(-1)?.review?.decision==='accepted'||
        (!writeDutyConflict(s,sessions.get(s.member),project.cwd,plan.spec.writeRoot)&&
          (!s.writePaths?.length||validWriteDirectory(project.cwd,sessions.get(s.member)?.cwd,plan.spec.writeRoot))));
      return [{...row,plan,id,ownerInfo:owner,projectName:project.name,membersValid,writeScopeValid,
        busyMembers:new Set(plan.steps.map(s=>s.member).filter(id=>sessions.get(id)?.isProcessing))}];
    });
  }
  attachDispatch(w, step, attempt, receipt) {
    const taskId=verifiedDispatchTask(step,attempt,receipt);
    if(!taskId)return false;
    const db=this.db,scope=[w.project,w.owner,w.name];
    db.exec('BEGIN IMMEDIATE');
    try {
      const row=db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get(...scope);
      const plan=row&&JSON.parse(row.data),s=plan?.steps.find(s=>s.id===step.id),a=s?.attempts.at(-1);
      const matches=s&&!s.executor&&plan.generation===w.plan.generation&&currentRound(plan)===currentRound(w.plan)&&hash(plan.spec)===hash(w.plan.spec)&&
        s.member===step.member&&a?.id===attempt.id&&a.requestKey===attempt.requestKey;
      let attached=false;
      if(matches&&a.taskId) attached=a.taskId===taskId;
      else if(matches&&!a.review&&a.message===attempt.message&&recordDispatchTask(db,a,taskId)) {
        db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(plan),...scope);
        attached=true;
      }
      db.exec('COMMIT');
      if(attached){w.plan=plan;w.data=JSON.stringify(plan);}
      return attached;
    } catch(error) {db.exec('ROLLBACK');throw error;}
  }
  passiveDispatchTask(w,step,attempt,receipt) {
    if(receipt?.sourceId!==w.owner||receipt.projectId!==w.project)return;
    const taskId=verifiedDispatchTask(step,attempt,receipt);
    if(!taskId)return;
    const prior=this.db.prepare('SELECT attempt FROM receipts WHERE id=?').get(taskId);
    if(!prior||prior.attempt===attempt.id)return taskId;
  }
  dispatchProgress(w,step,attempt,recover=true) {
    const live=isWorkDispatching(attempt.id)||
      (this.reviewInFlight?.work===w.id&&this.reviewInFlight.attempt===attempt.id);
    const lookup=this.s.collaboration.lookupDispatchReceipt;
    if(attempt.requestKey&&lookup&&w.membersValid&&!this.fault) {
      const result=lookup({owner:w.owner,projectId:w.project,requestKey:attempt.requestKey});
      if(result.state==='accepted') {
        const {receipt}=result;
        if(!recover) {
          const taskId=this.passiveDispatchTask(w,step,attempt,receipt);
          return taskId?{taskId}:'mismatch';
        }
        if(receipt?.sourceId===w.owner&&receipt.projectId===w.project&&this.attachDispatch(w,step,attempt,receipt))return 'bound';
        return 'mismatch';
      }
      if(result.state==='unavailable')return 'unavailable';
      if(result.state==='dispatching')return 'dispatching';
    }
    if(live)return 'dispatching';
    if(attempt.dispatchPhase==='prepared')return 'prepared';
    return 'unconfirmed';
  }
  inspect(w, taskSnapshots=new Map(), recover=true, locale, pendingFingerprint) {
    const t=wording(locale), dispatches=new Map();
    for(const s of w.plan.steps) {
      const a=s.attempts.at(-1);
      if(!s.executor&&a&&!a.taskId&&!a.review)dispatches.set(s.id,this.dispatchProgress(w,s,a,recover));
    }
    const hasTask=w.plan.steps.some(s=>s.attempts.at(-1)?.taskId&&!s.attempts.at(-1).review)||
      [...dispatches.values()].some(d=>d.taskId);
    if(hasTask&&!taskSnapshots.has(w.owner))taskSnapshots.set(w.owner,new Map(this.s.collaboration.snapshot(w.owner).map(t=>[t.id,t])));
    const tasks=hasTask?taskSnapshots.get(w.owner):undefined;
    const steps=w.plan.steps.map(s=>{
      const a=s.attempts.at(-1),confirmedId=dispatches.get(s.id)?.taskId;
      const t=tasks?.get(a?.taskId??confirmedId);
      const task=t?.sourceId===w.owner&&t?.recipientId===s.member?t:undefined;
      // Use the exact host task as presentation evidence, not as a ledger link.
      return {id:s.id,member:s.member,local:s.executor?.kind,dependsOn:s.dependsOn,attempt:a?.id,taskId:a?.taskId,
        review:a?.review?.decision,taskState:task?.state,revision:task?.revision,reviewable:reviewable(task)};
    });
    const blocked=steps.find(s=>s.review==='blocked');
    const missing=steps.find(s=>(s.taskId||dispatches.get(s.id)?.taskId)&&!s.review&&!s.taskState);
    const unconfirmed=steps.find(s=>!s.taskId&&['unavailable','unconfirmed','mismatch'].includes(dispatches.get(s.id)));
    const issue=unconfirmed&&dispatches.get(unconfirmed.id);
    const problem=blocked?{kind:'blocked',status:t('验收阻塞','Review blocked'),reason:t(`步骤 ${blocked.id} 的验收标记为阻塞，请查看验收意见`,`Step ${blocked.id} was marked blocked. See the review notes.`)}
      :missing?{kind:'receipt',status:t('回执待核对','Receipt needs review'),reason:t(`步骤 ${missing.id} 的已登记回执不可用，请核对原任务`,`The recorded receipt for step ${missing.id} is unavailable. Check the original task.`)}
      :unconfirmed?{kind:'dispatch',status:t('派发待核对','Dispatch needs review'),reason:t(
        `步骤 ${unconfirmed.id} 的派发${issue==='unavailable'?'回执不可读取':issue==='mismatch'?'回执不匹配':'结果未确认'}；请核对原回执，不会自动重发`,
        `Step ${unconfirmed.id}: ${issue==='unavailable'?'dispatch receipt unavailable':issue==='mismatch'?'dispatch receipt does not match':'dispatch not confirmed'}. Check the original receipt; no dispatch will be repeated automatically.`)}:null;
    const ready=steps.filter(s=>!s.local&&(!s.attempt||s.review==='revise')).filter(s=>s.dependsOn.every(id=>steps.find(p=>p.id===id)?.review==='accepted'));
    const review=steps.filter(s=>!s.local&&!s.review&&terminal(s.taskState));
    // Preparing or looking up a dispatch does not make transient host changes
    // a new coordination checkpoint. The bound task changes the fingerprint.
    const checkpoint=steps.map(({reviewable:_reviewable,...step})=>step);
    // A running member can replace its draft. That revision alone is not
    // progress; retain task transitions, reviews and terminal revisions.
    const fingerprint=w.plan.iteration ? hash([currentRound(w.plan),iterationTerminal(w.plan),
      checkpoint.map(({revision:_revision,taskState,...step})=>({...step,terminalState:terminal(taskState)?taskState:undefined}))])
      : hash(checkpoint.map(step=>terminal(step.taskState)?step:{...step,revision:undefined}));
    const legacyMatch=!w.plan.iteration && pendingFingerprint && pendingFingerprint!==fingerprint && pendingFingerprint===hash(checkpoint);
    const memberSteps=steps.filter(s=>!s.local&&!s.review&&['running','queued'].includes(s.taskState));
    return {fingerprint,legacyMatch,ready,review,problem,memberSteps,
      started:steps.some(s=>s.taskId||dispatches.get(s.id)?.taskId)||!!w.plan.iteration?.history?.length,
      dispatching:steps.some(s=>!s.taskId&&dispatches.get(s.id)==='dispatching'),
      prepared:steps.some(s=>!s.taskId&&dispatches.get(s.id)==='prepared'),
      running:steps.some(s=>!s.review&&s.taskState==='running'),
      queued:steps.some(s=>!s.review&&s.taskState==='queued')};
  }
  autoReviews(w) {
    if (typeof this.s.collaboration.dispatchInlineReview !== 'function') return [];
    return (w.plan.spec.steps ?? []).filter(s => s.mode === 'inline-review' && typeof s.autoReviewMaterial === 'string')
      .filter(s => !w.plan.steps.find(step => step.id === s.id)?.attempts.length)
      .map(s => ({ step: s.id, recipientId: s.member,
        requestKey: hash(['inline-review',w.id,s.id,...(w.plan.generation?[w.plan.generation]:[])]), message: s.autoReviewMaterial }));
  }
  startReview(w,r,review) {
    const {step, ...request}=review;
    const lookup=()=>this.db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get(w.project,w.owner,w.name);
    const store=(row,plan)=>{
      const saved=this.db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=? AND data=?')
        .run(JSON.stringify(plan),w.project,w.owner,w.name,row.data);
      if(saved.changes!==1)throw Error('协作计划已变化');
    };
    const reviewStep=plan=>plan.steps.find(s=>s.id===step);
    // Persist the original dispatch intent before calling the host. A restart
    // treats an unlinked attempt as uncertain; only receipt lookup may follow.
    const row=lookup(),plan=row&&JSON.parse(row.data),s=plan&&reviewStep(plan);
    if(!s||plan.generation!==w.plan.generation||s.attempts.length||hash(plan.spec)!==r.spec)return;
    const attempt={id:request.requestKey,requestKey:request.requestKey,message:request.message,dispatchPhase:'started',reviewOnly:true,autoReview:true};
    s.attempts.push(attempt);
    store(row,plan);
    w.plan=plan;w.data=JSON.stringify(plan);w.progress=undefined;
    const before=()=>{
      if(this.stopped||this.fault)throw Error('自动接续已停止');
      const live=this.records().find(item=>item.id===r.id);
      if(!live?.enabled||live.epoch!==r.epoch)throw Error('自动接续授权已变化');
      const p=JSON.parse(lookup().data),s=reviewStep(p),a=s?.attempts.at(-1);
      if(hash(p.spec)!==r.spec||s?.member!==request.recipientId||a?.id!==request.requestKey||
          a.message!==request.message||a.taskId||!s.dependsOn.every(id=>p.steps.find(d=>d.id===id)?.attempts.at(-1)?.review?.decision==='accepted'))
        throw Error('评审范围、派发记录或前置验收已变化');
    };
    this.reviewInFlight={work:w.id,attempt:attempt.id};
    void Promise.resolve().then(async()=>{
      before();
      const receipt=await this.s.collaboration.dispatchInlineReview({owner:w.owner,projectId:w.project,grantId:r.grantId,...request,before});
      if(this.stopped||this.fault)return;
      // Older hosts omit the two scope fields here; their authorized send is
      // already scope-bound. Background lookup always requires both fields.
      if((receipt?.sourceId===undefined||receipt.sourceId===w.owner)&&
        (receipt?.projectId===undefined||receipt.projectId===w.project))this.attachDispatch(w,s,attempt,receipt);
    }).catch(()=>{
      // A thrown result can still have a durable receipt; inspect the original
      // dispatch after this flight ends. Never invoke the send again here.
    }).finally(()=>{this.reviewInFlight=null;if(!this.stopped)this.tick();});
  }
  revoke(r) {
    const grant=this.s.messages.authorization(r.grantId);
    if(grant&&!grant.revoked)this.s.messages.revoke(r.grantId);
  }
  pause(r,state,reason) {
    // Revoke admission before persisting the paused UI state. A crash between
    // these stores must leave either a revoked grant or a durable pause, never
    // a recoverable queued notice with no remaining owner to cancel it.
    this.revoke(r);
    r.enabled=false;r.state=state;r.reason=reason;r.epoch=randomUUID();this.save(r);
  }
  submit(r) {
    // A crash after crossing into the host must not look like an unstarted intent.
    r.pending.submitting=true;this.save(r);
    let receipt;
    try {
      receipt=this.s.messages.submit(r.pending.request);
    } catch (error) {
      if(error?.code!=='EXTENSION_MESSAGE_REJECTED')throw error;
      if(Number.isSafeInteger(error.retryAt)&&error.retryAt>0) {
        // The host confirmed no admission. Retry only this saved intent after its deadline.
        delete r.pending.submitting;r.pending.retryAt=error.retryAt;r.state='ready';this.save(r);
        return null;
      }
      this.pause(r,'error','本工作流的接续通知未受理，请核对后恢复');
      return null;
    }
    delete r.pending.submitting;delete r.pending.retryAt;
    if(Number.isSafeInteger(receipt?.createdAt))r.lastAt=receipt.createdAt;
    this.save(r);return receipt;
  }
  suspendAll(error) {
    this.fault=String(error);
    try{this.s.messages.suspendAdmission?.();}catch{}
    let active=[];
    try {
      active=this.records().filter(r=>r.enabled);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for(const r of active)this.save({...r,enabled:false,state:'error',reason:'接续服务异常，请核对后手动恢复',epoch:randomUUID()});
        this.db.exec('COMMIT');
      } catch (e) {this.db.exec('ROLLBACK');throw e;}
    } catch { /* When this store is unavailable, still try to revoke host admission. */ }
    for(const r of active)try{this.revoke(r);}catch{}
    // Do not leave pre-fault notifications advertising work we can no longer verify.
    try{this.s.activities?.replace([]);}catch{}
  }
  policies() {return this.s.messages.workflowPolicies?.()??[];}
  enroll(policies,host,works,records,taskSnapshots) {
    // A recorded attempt (including a pause) is never silently re-armed.
    const known=this.db.prepare('SELECT 1 FROM continuation WHERE id=?');
    const active=new Set(records.filter(r=>r.enabled && works.has(r.id)).map(r=>works.get(r.id).owner));
    const query=this.db.prepare(`SELECT project,owner,name,data FROM work AS w WHERE project=? AND owner=?
      AND json_extract(data,'$.createdAt')>? AND coalesce(json_extract(data,'$.iteration.state'),'active')='active'
      AND json_extract(data,'$.reviewCycle') IS NULL
      AND json_extract(data,'$.closure') IS NULL AND (
        EXISTS (SELECT 1 FROM json_each(w.data,'$.steps') AS s WHERE json_type(s.value,'$.attempts[#-1].taskId')='text'
          OR json_type(s.value,'$.attempts[#-1].requestKey')='text')
        OR json_array_length(data,'$.iteration.history')>0) ORDER BY rowid`);
    for(const policy of policies) {
      if(!policy.available||active.has(policy.owner))continue;
      const rows=query.all(policy.projectId,policy.owner,Math.max(policy.enabledAt,this.now()-7*86400000));
      for(const w of this.works(id=>!known.get(id),host,rows)) {
        if(!w.membersValid||!w.writeScopeValid||endState(w.plan)||w.plan.steps.some(s=>s.executor||s.mode==='inline-review')||!w.plan.generation)continue;
        // A prepared key is a lookup candidate, not proof that work started.
        // The same original receipt checks also cover lost acknowledgement.
        const progress=this.inspect(w,taskSnapshots,false);
        if(!progress.started||progress.problem)continue;
        // Only the host derives bounded, fixed-message grants from the exact
        // project/owner approval. No file, review material or goal is sent here.
        const grantId=this.s.messages.workflowGrant({policyId:policy.id,projectId:w.project,owner:w.owner,
          work:w.name,generation:w.plan.generation,createdAt:w.plan.createdAt});
        if(!grantId||this.s.messages.authorization(grantId)?.revoked!==false)continue;
        const r={id:w.id,spec:hash(w.plan.spec),enabled:true,grantId,epoch:randomUUID(),seq:0,state:'waiting',pending:null,policyId:policy.id};
        this.save(r);records.push(r);works.set(w.id,w);break;
      }
    }
  }
  tick(includeView=false,projectId) {
    if(this.stopped||this.fault)return;
    try {
      const policies=this.policies();
      const records=this.records(!includeView);
      // Stop monitoring genuinely terminal work after its grant is revoked.
      const tracked=new Set(records.filter(r=>!r.retired||r.enabled).map(r=>r.id));
      const host=includeView||tracked.size||policies.length?this.s.host.snapshot():undefined;
      const include=(id,project)=>tracked.has(id)||(includeView&&(!projectId||project===projectId));
      const works=new Map((host?this.works(include,host,includeView?undefined:this.trackedRows(tracked)):[]).map(w=>[w.id,w]));
      const taskSnapshots=new Map();
      if(policies.some(p=>p.available))this.enroll(policies,host,works,records,taskSnapshots);
      for(const r of records) {
        const w=works.get(r.id);
        if(!r.enabled) {
          if(!r.retired) {
            this.revoke(r); // Older partial pause commits must still revoke admission first.
            if(w&&endState(w.plan)) {r.retired=true;this.save(r);}
          }
          continue;
        }
        if(!w||w.plan.reviewCycle||!w.membersValid||hash(w.plan.spec)!==r.spec) {this.pause(r,'blocked','项目、成员或任务范围已变化，请重新确认');continue;}
        if(!w.writeScopeValid) {this.pause(r,'blocked','项目根目录或成员工作目录已变化，请重新确认写入范围');continue;}
        const grant=this.s.messages.authorization(r.grantId);
        if(!grant||grant.revoked) {this.pause(r,'paused','授权已撤销，或用户已停止协调对话');continue;}
        const ended=endState(w.plan);
        if(ended) {
          const reason=planClosure(w.plan)?'该计划已结束，不再接续':ended==='limited'?limitReason(iterationView(w.plan)):ended==='stalled'?'本轮没有可核验的新进展，不再自动接续':
            w.plan.iteration?'全部必需条件已按设定次数验收通过':'本工作流全部步骤已验收';
          r.retired=true;this.pause(r,ended,reason);continue;
        }
        const current=w.progress=this.inspect(w,taskSnapshots,true,undefined,r.pending?.fingerprint);
        if(current.problem) {this.pause(r,'blocked',current.problem.reason);continue;}
        if(r.pending) {
          if(r.pending.submitting) {
            this.pause(r,'error','接续提交未确认，请核对协调对话后手动恢复');continue;
          }
          // Only migrate an exact pre-upgrade checkpoint. Keep the original
          // key and request even when the receipt is still in backoff.
          if(current.legacyMatch) {
            r.pending.fingerprint=current.fingerprint;
            this.save(r);
          }
          let receipt=this.s.messages.lookup(r.pending.key);
          const obsolete=current.fingerprint!==r.pending.fingerprint||current.dispatching;
          // The exact submission is persisted before calling the host. Recovery may
          // retry only this same key and payload; a running/uncertain turn is never replayed.
          if(!receipt) {
            if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns||r.pending.request.expiresAt<=this.now()) {
              this.pause(r,'paused','待发送通知或接续授权已到期，请核查后恢复');continue;
            }
            if(obsolete||r.pending.superseded) {r.pending=null;r.observed=null;this.save(r);continue;}
            if(r.pending.retryAt>this.now())continue;
            receipt=this.submit(r);
            if(!receipt)continue;
          }
          if(Number.isSafeInteger(receipt.createdAt))r.lastAt=receipt.createdAt;
          if(receipt.state==='queued'&&!r.pending.superseded&&obsolete) {
            // Record our cancellation intent before cancelling in the host store.
            // A restart can then distinguish supersession from an external stop.
            r.pending.superseded=true;this.save(r);
          }
          if(r.pending.superseded&&['queued','cancelled'].includes(receipt.state)) {
            if(receipt.state==='queued')this.s.messages.cancel(r.pending.key);
            r.pending=null;r.observed=null;r.state=current.dispatching?'dispatching':'waiting';this.save(r);continue;
          }
          if(['queued','running'].includes(receipt.state)) {
            r.state=receipt.state;this.save(r);continue;
          }
          if(receipt.state!=='completed') {this.pause(r,'error','接续未确认完成，请查看协调对话后手动恢复');continue;}
          // Keep the completed receipt durable until its progress decision is saved.
          if(current.fingerprint===r.pending.fingerprint) {
            if(current.dispatching) {r.state='dispatching';this.save(r);continue;}
            r.pending=null;this.pause(r,'stalled','协调轮次结束，但没有验收、返工或派发进展');continue;
          }
          r.pending=null;
        }
        if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns) {this.pause(r,'paused','本次接续授权已到期或达到次数上限');continue;}
        if(current.dispatching) {r.state='dispatching';r.observed=null;this.save(r);continue;}
        const automatic=this.autoReviews(w).filter(s=>r.autoKeys?.includes(s.requestKey)&&current.ready.some(step=>step.id===s.step));
        const candidate=automatic.find(s=>!w.busyMembers.has(s.recipientId));
        if(candidate&&!this.reviewInFlight){this.startReview(w,r,candidate);continue;}
        const manualReady=current.ready.filter(s=>!automatic.some(a=>a.step===s.id));
        if(!manualReady.length&&!current.review.length) {r.state=current.prepared?'prepared':'waiting';r.observed=null;this.save(r);continue;}
        r.state='ready';
        if(w.ownerInfo.isProcessing) {r.observed=null;this.save(r);continue;}
        if(r.observed!==current.fingerprint) {r.observed=current.fingerprint;r.observedAt=this.now();this.save(r);continue;}
        if(this.now()-r.observedAt<this.delay||this.now()-(r.lastAt??0)<30000) {this.save(r);continue;}
        const key=`continue:${r.id}:${r.epoch}:${++r.seq}`;
        const round=currentRound(w.plan);
        const changes=`${round===undefined?'':`第 ${round} 轮；`}${current.review.length} 项待验收（${[...new Set(current.review.map(s=>s.taskState))].join(',')||'无'}），${manualReady.length} 项 ready；详细任务与回执请查询工作流`;
        const request={grantId:r.grantId,key,values:{changes},expiresAt:this.now()+86400000};
        r.pending={key,request,fingerprint:current.fingerprint};r.lastAt=this.now();r.state='queued';this.save(r);
        this.submit(r);
      }
      // Read-only progress publication must not revoke otherwise valid grants.
      try {this.publish(works,records,taskSnapshots,host);this.progressError=null;}
      catch(error) {
        if(this.progressError!==String(error))console.warn('Project workflow progress unavailable:',String(error));
        this.progressError=String(error);
        try{this.s.activities?.replace([]);}catch{/* Optional hint service unavailable. */}
      }
      return {works,records,taskSnapshots,host};
    } catch(e) {this.suspendAll(e);}
  }
  workflowFacts(works,taskSnapshots=new Map(),requestOwnerOnly=false,records=new Map()) {
    const scoped=new Map(),facts=new Map();
    for(const w of works) {
      if(endState(w.plan))continue;
      let wake;
      const record=records.get(w.id);
      if(record?.enabled&&record.pending)try {
        const state=this.s.messages.lookup(record.pending.key)?.state;
        if(state==='queued'||state==='running')wake=state;
      }catch{/* A stale or missing wake is not a live status. */}
      const attempts=w.plan.steps.flatMap(step=>{const a=step.attempts.at(-1);return a&&!a.review?[{step,a}]:[];});
      if(!attempts.length){if(wake)facts.set(w.id,{running:true,executing:true,wake});continue;}
      const group=JSON.stringify([w.project,w.owner]);
      if(!scoped.has(group)) {
        let tasks=taskSnapshots.get(w.owner),requests=[];
        try {
          if(!tasks){tasks=new Map(this.s.collaboration.snapshot(w.owner).map(t=>[t.id,t]));taskSnapshots.set(w.owner,tasks);}
        } catch {tasks=new Map();}
        try {requests=this.s.collaboration.workflowRequests?.({projectId:w.project,owner:w.owner})??[];} catch {/* Optional host fact is temporarily unavailable. */}
        if(!Array.isArray(requests))requests=[];
        scoped.set(group,{tasks,requests});
      }
      const {tasks,requests}=scoped.get(group);
      let running=!!wake,executing=!!wake,request;
      const approvalSteps=new Set(), memberProgress={running:0,queued:0,review:0,check:0};
      for(const {step,a} of attempts) {
        let taskId=a.taskId;
        if(!taskId&&!step.executor&&a.requestKey)try {
          const found=this.s.collaboration.lookupDispatchReceipt?.({projectId:w.project,owner:w.owner,requestKey:a.requestKey});
          if(found?.state==='accepted')taskId=this.passiveDispatchTask(w,step,a,found.receipt);
        } catch {/* An unbound attempt by itself is not evidence of running work. */}
        const task=taskId?tasks.get(taskId):undefined;
        const owned=task?.sourceId===w.owner&&task?.recipientId===step.member;
        const local=!!step.executor;
        const activeTask=owned&&task.state==='running';
        if(local?isWorkLocalRunning(a.id):owned&&['queued','running'].includes(task.state))executing=true;
        if(executing||(local?a.localReceipt?.state==='completed':owned&&reviewable(task)))running=true;
        const matching=requests.filter(r=>r&&typeof r.requestId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(r.requestId)&&
          typeof r.conversationId==='string'&&/^[-a-zA-Z0-9]{1,100}$/.test(r.conversationId)&&(!requestOwnerOnly||r.conversationId===w.owner)&&
          Number.isFinite(r.expiresAt)&&r.expiresAt>this.now()&&(local?
            r.attemptId===a.id&&!r.taskId&&!a.localReceipt&&r.conversationId===w.owner:
            activeTask&&r.taskId===taskId&&!r.attemptId&&r.conversationId===step.member));
        if(matching.length)approvalSteps.add(step.id);
        if(requestOwnerOnly&&!local&&owned) {
          if(activeTask&&!matching.length)memberProgress.running++;
          else if(task.state==='queued')memberProgress.queued++;
          else if(reviewable(task))memberProgress.review++;
          else if(terminal(task.state)) {
            memberProgress.check++;
            if(task.state!=='completed')memberProgress.failed=true;
          }
        }
        for(const r of matching)if(!request||r.expiresAt<request.expiresAt||
            (r.expiresAt===request.expiresAt&&r.requestId<request.requestId))request=r;
      }
      if(request||running||Object.values(memberProgress).some(Boolean))
        facts.set(w.id,{request,approvalSteps,running:!request&&running,executing,wake,memberProgress});
    }
    return facts;
  }
  publish(works,records,taskSnapshots=new Map(),snapshot) {
    if(!this.s.activities)return;
    const legacy=records.filter(r=>works.has(r.id)&&!endState(works.get(r.id).plan)).sort(enabledFirst).map(r=>{
      const w=works.get(r.id),state=liveState(r);
      return {id:r.id,projectId:w.project,sessionId:w.owner,state,label:`${w.name} · ${labels[state]??state}`};
    });
    const candidates=this.ledgerRows().started;
    const active=new Map((candidates.length?this.works(undefined,snapshot,candidates):[]).map(w=>[w.id,w]));
    for(const r of records)if(r.enabled&&r.pending&&works.has(r.id)&&!active.has(r.id))active.set(r.id,works.get(r.id));
    const facts=this.workflowFacts(active.values(),taskSnapshots,false,new Map(records.map(r=>[r.id,r]))),groups=new Map();
    for(const w of active.values()) {
      const f=facts.get(w.id);if(!f)continue;
      const id=hash(['workflow-progress',w.project,w.owner]);
      if(!groups.has(id))groups.set(id,{id,projectId:w.project,sessionId:w.owner,running:0,confirmation:0,sessions:new Map()});
      const g=groups.get(id);
      if(f.request){g.confirmation++;const id=f.request.conversationId;g.sessions.set(id,(g.sessions.get(id)??0)+1);}
      else if(f.running)g.running++;
    }
    const summaries=[...groups.values()].sort((a,b)=>Number(!!b.confirmation)-Number(!!a.confirmation)).map(({running,confirmation,sessions,...g})=>
      ({...g,label:'工作流',state:confirmation?'confirmation':'running',progress:{resourceId:'ashub-project-progress',running,confirmation,
        ...(confirmation?{approvalSessions:[...sessions].map(([sessionId,count])=>({sessionId,count}))}:{})}}));
    this.s.activities.replace([...summaries,...legacy].slice(0,100));
  }
  planPage(all,records,requestedPage,history,facts=new Map()) {
    const active=[],ended=[];
    for(const w of all)(endState(w.plan)?ended:active).push(w);
    const priority=w=>facts.get(w.id)?.request?2:facts.get(w.id)?.executing?1:0;
    const works=history?ended:active.sort((a,b)=>priority(b)-priority(a)||enabledFirst(records.get(a.id),records.get(b.id)));
    const pages=Math.max(1,Math.ceil(works.length/pageSize));
    const page=Number.isSafeInteger(requestedPage)?Math.min(pages-1,Math.max(0,requestedPage)):0;
    return {active,ended,pages,page,rows:works.slice(page*pageSize,(page+1)*pageSize)};
  }
  selectionKey(w,r) {
    // Historical attempts and host tasks outlive this ledger. The plan's stored
    // revision changes in the same transaction as its archived rounds.
    return hash([w.id,w.data,r??null]);
  }
  assertDeleteReady(w) {
    // A legacy direct send has no last-moment admission check at the host.
    // Once it returns, deleting the ledger need not wait for the member task.
    if(w.plan.steps.some(s=>s.attempts.some(a=>isUnguardedWorkDispatching(a.id))))
      throw Error(`计划 ${w.name} 的旧式派发正在提交；请在派发返回后刷新再删除。`);
  }
  prepareDelete(input,scope) {
    const projectId=scope.projectId;
    if(!projectId||!input||Object.keys(input).some(k=>!['page','list','keys'].includes(k))||
        typeof input.page!=='string'||!/^\d{1,9}$/.test(input.page)||!['history','current'].includes(input.list)||
        !Array.isArray(input.keys)||!input.keys.length||input.keys.length>pageSize||
        Array.from(input.keys).some(k=>typeof k!=='string'||!/^[a-f0-9]{64}$/.test(k))||new Set(input.keys).size!==input.keys.length)
      throw Error('请在桌面项目进度中选择当前页可删除的计划');
    const history=input.list==='history',page=Number(input.page),keys=[...input.keys];
    const eligible=()=>{
      if(this.stopped)throw Error('计划账本暂不可用');
      const records=new Map(this.records().map(r=>[r.id,r]));
      const all=this.works((_id,p)=>p===projectId);
      const view=this.planPage(all,records,page,history,history||this.fault?undefined:this.workflowFacts(all,new Map(),false,records));
      const byKey=new Map(view.rows.map(w=>{const record=records.get(w.id);return [this.selectionKey(w,record),{...w,record}];}));
      return keys.map(key=>{
        const w=byKey.get(key);
        if(!w)throw Error('所选计划已变化或不再可删除，请刷新后重新选择');
        return w;
      });
    };
    const selected=eligible(),t=wording(scope.locale);
    selected.forEach(w=>this.assertDeleteReady(w));
    return {preview:{title:t(`永久删除 ${selected.length} 个协作计划`,`Permanently delete ${selected.length} workflow records`),fields:[
      {label:t('项目','Project'),value:selected[0].projectName},
      {label:t('计划 · 协调对话','Workflow · Coordinator'),value:selected.map(w=>`${w.name} · ${w.ownerInfo.title ? `${w.ownerInfo.title} (${w.owner})` : w.owner}`).join('\n')},
      {label:t('影响','Effect'),value:t('永久删除所选计划、轮次、验收记录及其结论索引，不可撤销。会撤销这些计划的自动接续并停止待发的接续通知；不会取消已开始的任务，不会删除对话、文件或任务回执。','This permanently removes the selected plans, rounds, reviews and indexed conclusions and revokes their queued reminders. It does not cancel work in progress or delete conversations, files or task receipts.') },
    ]},execute:(_grant,context)=>{
      if(context?.projectId!==projectId)throw Error('项目范围已变化，请重新确认');
      this.db.exec('BEGIN IMMEDIATE');
      let result, revoked=false;
      try {
        const delWork=this.db.prepare('DELETE FROM work WHERE project=? AND owner=? AND name=? AND data=?');
        const delRounds=this.db.prepare('DELETE FROM work_rounds WHERE project=? AND owner=? AND name=?');
        const delContinuation=this.db.prepare('DELETE FROM continuation WHERE id=?');
        const current=eligible();
        current.forEach(w=>this.assertDeleteReady(w));
        const grants=[];
        for(const {record:r} of current)if(r) {
          if(typeof r.grantId!=='string'||!r.grantId)throw Error('无法确认本计划的接续授权；整批未删除。');
          try {
            const grant=this.s.messages.authorization(r.grantId);
            if(grant&&grant.revoked!==true)grants.push(r.grantId);
          } catch {throw Error('无法读取接续授权；整批未删除。');}
        }
        // Revoke durably before deleting the only record of the grant. If the
        // process stops or SQL rolls back, already revoked grants stay revoked;
        // the normal scheduler reconciles those plans without replaying them.
        for(const grant of new Set(grants))try {
          this.s.messages.revoke(grant);
          if(this.s.messages.authorization(grant)?.revoked!==true)throw Error('Revocation unconfirmed');
          revoked=true;
        } catch {throw Error('接续授权撤销未确认，整批未删除；部分接续可能已停止，请刷新后核对。');}
        for(const w of current) {
          const tuple=[w.project,w.owner,w.name];
          delRounds.run(...tuple);delContinuation.run(w.id);
          if(delWork.run(...tuple,w.data).changes!==1)throw Error('计划已变化，请重新确认');
        }
        result=this.view(page,{...scope,...context,projectId},history,true);
        this.db.exec('COMMIT');
      } catch(error) {
        this.db.exec('ROLLBACK');
        if(revoked)throw Error(`计划删除未提交；已撤销的接续保持停止。${String(error?.message??error)}`);
        throw error;
      }
      if(!this.fault)try {
        const works=new Map(this.works().map(w=>[w.id,w]));
        this.publish(works,this.records());
      } catch {/* The next poll reconciles derived activity hints. */}
      // SQLite data_version only tracks other connections' writes.
      this.mobileVersion=undefined;
      try{this.syncMobileResources();}catch{/* Optional discovery is retried by the regular poll. */}
      return result;
    }};
  }
  readProjectView(context={}) {
    const {page,history}=projectViewPosition(context.viewKey);
    return this.view(page,context,context.projectId?history:false,true);
  }
  view(requestedPage=0,{projectId,locale,viewKey}={},history=false,passive=false) {
    const keyed=!!projectId&&viewKey!==undefined, en=locale==='en', t=wording(locale);
    const snapshot=passive?undefined:this.tick(true,projectId), scoped=(_id,p)=>!projectId||p===projectId;
    let records,all,project,host;
    try {
      records=new Map((snapshot?.records??this.records()).map(r=>[r.id,r]));
      host=snapshot?.host??this.s.host.snapshot();
      all=snapshot?[...snapshot.works.values()].filter(w=>scoped(w.id,w.project)):this.works(scoped,host);
      project=host.projects.find(p=>p.id===projectId);
    } catch(error) {
      if(!this.fault)throw error;
      return {refresh:true,actions:[],rows:[],note:'自动接续已停止：'+this.fault};
    }
    // Choose a default only on entry. A keyed read must preserve even an empty
    // list while clamping its page to the available records.
    const initial=history===null;
    if(initial)history=all.length>0&&all.every(w=>endState(w.plan));
    if(!keyed&&projectId&&!all.length)history=false;
    const taskSnapshots=snapshot?.taskSnapshots??new Map();
    const facts=projectId&&!history&&!this.fault?this.workflowFacts(all,taskSnapshots,false,records):new Map();
    const {active,ended,pages,page,rows}=this.planPage(all,records,requestedPage,history,facts);
    const list=history?'history':'current', position={page:String(page),list};
    const actions=[],nav=(id,label,p)=>action(id,label,{page:String(p),...(history?{list:'history'}:{})});
    if(page>0)actions.push(nav('page-prev',en?'Previous':'上一页',page-1));
    if(page+1<pages)actions.push(nav('page-next',en?'Next':'下一页',page+1));
    if(history)actions.push(action('page-current',en?'Back to current':'返回当前计划',{page:'0'}));
    else if(ended.length||keyed&&all.length)actions.push(action('page-history',en?`Ended (${ended.length})`:`已结束（${ended.length}）`,{page:'0'}));
    // Old clients have no read position. An explicitly chosen view with records
    // stays put and can be refreshed in place without consulting the default URL.
    if(projectId&&!keyed&&all.length)actions.push(action('reload-view',en?'Refresh this list':'刷新此列表',position));
    const empty=keyed&&!rows.length?(history?{
      title:en?'No ended workflows':'暂无已结束计划',detail:en?'Stopped and completed plans remain here for reference.':'已完成、停止或被接替的计划会保留在这里。',
    }:ended.length?{
      title:en?'No current workflows':'暂无当前计划',detail:en?'Earlier workflows are available under Ended.':'可以切换到「已结束」查阅以往的计划。',
    }:{title:en?'No workflows yet':'还没有协作计划',detail:en?'A plan will appear when the coordinator registers it.':'协调对话登记计划后，进度会显示在这里。'}):undefined;
    let note='开启后，有待验收交付或就绪步骤时唤起协调对话，不改变工具权限。';
    if(keyed||projectId&&rows.length)note='';
    else if(history)note=`已结束（${ended.length}）`;
    else if(!active.length&&ended.length)note='当前没有进行中的协作计划。';
    else if(projectId&&!all.length)note=locale==='en'
      ? 'No collaboration plans for this project yet. A plan will appear here once the coordinating conversation registers it.'
      : '这个项目还没有协作计划。协调对话登记计划后，进度会显示在这里。';
    if(this.fault)note='自动接续已停止：'+this.fault;
    if(projectId&&!history&&!this.fault&&this.s.messages.workflowPolicies) {
      const en=locale==='en',policy=this.policies().find(p=>p.projectId===projectId);
      if(policy) {
        const owner=host.sessions.find(s=>s.instanceId===policy.owner)?.title;
        note=policy.available?(en?`Project auto-continue is on${owner?' · '+owner:''}`:`项目自动接续已开启${owner?' · '+owner:''}`)
          :(en?'Coordinator scope has changed.':'协调对话范围已变化，项目接续不可用。');
        actions.push(action('policy-off',en?'Turn off auto-continue':'关闭项目自动接续',{policy:policy.id}));
      } else if(host.sessions.some(s=>project?.sessionIds.includes(s.instanceId)&&eligibleCoordinator(s)))
        actions.push(action('policy-setup',en?'Set up auto-continue…':'设置项目自动接续…'));
    }
    const viewRows=rows.map(w=>{
      const stored=records.get(w.id),r=this.visibleContinuation(stored),iteration=displayIteration(w.plan),outcome=endState(w.plan),state=outcome??liveState(r);
      const values={id:w.id,epoch:stored?.epoch??'',page:String(page)};
      const scopeIssue=!w.membersValid?t('当前有成员不可用或文字评审未授权','A member or text-review authorization is unavailable.'):
        !w.writeScopeValid?t('项目根目录或成员工作目录已变化，请重新确认写入范围','A project or member directory changed. Reconfirm the write scope.'):undefined;
      const fact=facts.get(w.id),request=fact?.request;
      const localSteps=projectId&&!outcome?localProgress(w.plan,locale,fact?.approvalSteps):[];
      let progress=en?undefined:w.progress;
      if(!progress&&!outcome&&!this.fault&&(projectId||!scopeIssue)) {
        try {progress=this.inspect(w,taskSnapshots,!passive,locale);}
        catch {progress={ready:[],review:[],problem:{status:t('回执待核对','Receipt needs review'),reason:t('任务状态暂不可读取','Task status is unavailable.')}};}
      }
      const selectionKey=projectId ? this.selectionKey(w,stored) : undefined;
      const rowActions=this.fault||outcome||r?.state==='unknown'?[]:r?.enabled?[action('pause',t('暂停接续','Pause auto-continue'),values)]:
        !w.plan.reviewCycle&&!scopeIssue&&!progress?.problem?[action('enable',state==='off'?t('开启自动接续','Enable auto-continue'):t('恢复接续','Resume auto-continue'),values)]:[];
      if(projectId&&history&&!this.fault&&outcome==='limited') {
        const candidate=this.cycleSource(w,host);
        if(candidate)rowActions.push(action('new-review-cycle',t('新建审查周期…','New review cycle…'),{id:w.id,token:candidate.token}));
      }
      const stopPrimary=projectId&&!outcome&&(fact?.executing||request);
      if(projectId&&!outcome) {
        const params={id:w.id,token:this.planToken(w)};
        rowActions.push(action('stop-work',locale==='en'?'Stop workflow':'停止工作流',params));
        if(all.some(v=>v.owner===w.owner&&v.id!==w.id&&!planClosure(v.plan)))
          rowActions.push(action('choose-successor',locale==='en'?'Mark as replaced…':'标记已接替…',params));
      }
      let status=request?t('待你确认','Needs your confirmation'):endLabel(outcome,iteration,locale)??(outcome==='limited'?limitReason(iteration,locale):
        outcome==='stalled'?t('迭代已停止，无新进展','Stopped · no new progress'):
        fact?.wake?stateLabel(fact.wake,locale):projectId&&progress?taskStatus(w,progress,localSteps,locale):stateLabel(state,locale));
      const owner=w.ownerInfo.title||w.owner;
      const localDetail=localSteps.map(s=>s.status===status?s.hint:`${s.status}${t('：',': ')}${s.hint}`);
      const roundOutcomes=t({met:'已达标',progress:'有新进展',stalled:'无进展'},{met:'Passed',progress:'New progress',stalled:'No progress'});
      const rounds=iteration ? [roundSummary(iteration,outcome,locale,progress?.review.some(s=>s.taskState!=='completed')),
        ...(outcome==='limited'?[status]:[]),
        ...iteration.history.filter(round=>count(round?.round)&&Object.hasOwn(roundOutcomes,round.outcome)).slice(-3).reverse().map(round=>t(`第 ${round.round} 轮：`,`Round ${round.round}: `)+
          (round.repeated?t('重复证据','Duplicate evidence'):roundOutcomes[round.outcome]))] : [];
      const problem=scopeIssue??progress?.problem?.reason;
      // Keep the historical reason in the ledger, but do not ask the user to
      // resolve a blocker that has already cleared.
      const previousReason=r?.state==='blocked'?null:r?.reason;
      const closure=planClosure(w.plan);
      const closedNote=closure?.successor?(locale==='en'?`Replacement: ${closure.successor}`:`接替计划：${closure.successor}`):null;
      const stopNote=stopWarning(closure?.unconfirmedStops,locale);
      const prior=!outcome&&previousReason&&previousReason!==problem?t(`上次接续：${previousReason}`,`Last continuation: ${previousReason}`):null;
      const approvalNote=request?t('关联步骤正在等待你的批准，请打开原请求核对。','A linked workflow step is waiting for your approval. Open the original request to review.'):null;
      const factsDetail=projectId&&!outcome?stepSummary(progress,fact,status,locale):null;
      const coordinator=t(`协调对话：${owner}`,`Coordinator: ${owner}`), auto=continuationStatus(r,outcome,locale);
      const byline=w.plan.reviewCycle?coordinator+t(` · 手动审查周期，来源：${w.plan.reviewCycle.source}`,` · Manual review cycle from ${w.plan.reviewCycle.source}`):
        keyed&&outcome?coordinator:coordinator+t(` · 自动接续：${auto}`,` · Auto-continue: ${auto}`);
      const detail=keyed?[closedNote,stopNote,!outcome&&problem,en?null:prior,factsDetail,rounds[0],...localDetail,byline]:
        projectId?[w.plan.goal,approvalNote,byline,closedNote,stopNote,outcome?null:problem,prior,factsDetail,...rounds,...localDetail]
        :[`${w.projectName} · ${owner}`,w.plan.goal,closedNote,stopNote,outcome?null:problem??previousReason,...rounds];
      // Durable diagnostics and user content remain verbatim, even when the UI locale changes.
      const extra=keyed?[w.plan.goal, ...rounds.slice(outcome==='limited'?2:1), en?prior:null].filter(Boolean).join('\n\n'):'';
      const statusTone=request||(!outcome&&problem)||outcome==='limited'||outcome==='stalled'?'attention':
        outcome==='completed'?'success':fact?.executing?'active':'neutral';
      if(iteration && state==='off' && !projectId) status=roundLabel(iteration.round,locale,status);
      return {rowId:w.id,title:w.name,conversationId:request?.conversationId??w.owner,status,detail:detail.filter(Boolean).join('\n'),actions:rowActions,
        ...(keyed?{statusTone,...(extra?{disclosure:{label:en?(iteration?'Goal and round history':'Workflow goal'):(iteration?'目标与轮次记录':'工作目标'),detail:extra}}:{})}:{}),
        ...(request?{approvalRequestId:request.requestId}:{}),
        ...(selectionKey?{selectionKey}:{}),...(projectId&&rowActions.length?{primaryAction:stopPrimary?'stop-work':rowActions[0].id}:{})};
    });
    return {refresh:keyed||(!history&&page===0&&(!projectId||initial||!all.length)),actions,
      note:[note,pages>1?(en?`Page ${page+1} of ${pages}`:`第 ${page+1}/${pages} 页`):''].filter(Boolean).join(' · '),rows:viewRows,
      ...(keyed?{viewKey:`${history?'ended':'current'}-${page}`,...(empty?{empty}:{})}:{}),
      ...(projectId?{title:en?'Workflows':'工作流',...(project?.name?{subtitle:project.name}:{})}:{}),
      ...(projectId&&(all.length||keyed&&history)?{filters:[
        {action:'page-current',label:en?'Current':'当前计划',count:active.length,active:!history},
        {action:'page-history',label:en?'Ended':'已结束',count:ended.length,active:history},
      ]}:{}),
      ...(viewRows.some(row=>row.selectionKey)?{selection:{action:'delete-plans',values:position}}:{})};
  }
  boardBack(scope) {
    const {page,history}=projectViewPosition(scope.viewKey);
    return action('reload-view',scope.locale==='en'?'Back to workflows':'返回工作流',{page:String(page),list:history?'history':'current'});
  }
  projectPolicy(actionId,input,scope) {
    const {projectId,locale}=scope;
    const redraw=context=>this.readProjectView({...scope,...context,projectId});
    const choices=()=>{
      if(!projectId||this.stopped||this.fault||!this.s.messages.workflowPolicies)throw Error('项目自动接续不可用');
      const host=this.s.host.snapshot(),p=host.projects.find(p=>p.id===projectId);
      if(!p)throw Error('项目已变化');
      const members=host.sessions.filter(s=>p.sessionIds.includes(s.instanceId)&&eligibleCoordinator(s));
      const pinned=new Set(p.pinnedSessionIds??[]);
      return {p,members:members.sort((a,b)=>Number(pinned.has(b.instanceId))-Number(pinned.has(a.instanceId))),policy:this.policies().find(r=>r.projectId===projectId)};
    };
    const {p,members,policy}=choices(),en=locale==='en';
    if(actionId==='policy-off') {
      if(!policy||policy.id!==input.policy)throw Error('项目接续授权已变化，请刷新');
      return {execute:(_grant,context)=>{
        if(choices().policy?.id!==policy.id)throw Error('项目接续授权已变化，请刷新');
        this.s.messages.revoke(policy.id);this.tick();return redraw(context);
      }};
    }
    if(policy)throw Error('项目自动接续已设置；更换协调对话前请先关闭');
    if(actionId==='policy-setup') {
      if(!members.length)throw Error('项目中没有可用的协调对话');
      return {execute:()=>({refresh:false,rows:[],actions:[this.boardBack(scope)],
        ...(scope.viewKey?{heading:en?'Project auto-continue':'项目自动接续'}:{}),
        note:en?'Automatically nudge the selected coordinator for eligible workflows started after setup. Existing tool approvals are unchanged.':'只接续开启后登记、且已启动的普通成员计划。已登记的计划与工具审批不变。',
        form:{action:'policy-confirm',values:{},submit:en?'Enable for this project':'为此项目开启',fields:[{id:'owner',label:en?'Coordinator':'协调对话',type:'select',
          value:members[0].instanceId,options:members.map(s=>({value:s.instanceId,label:`${s.title||'未命名对话'} · ${s.instanceId}`.slice(0,200)}))}]}})};
    }
    const owner=input.owner;
    if(actionId!=='policy-confirm'||!members.some(s=>s.instanceId===owner))throw Error('请选择该项目当前可用的协调对话');
    const template='工作流 {{work}} 有待处理状态。仅用 project_work_status 核对这个已经启动的计划；如果已停止或结束，不执行后续动作。按原权限独立核对交付及验收，再派发已经授权的普通成员后继。不要执行本地步骤、追加文字评审、运行其他工作流、自动批准任何操作或扩大原任务。\n{{changes}}';
    return {workflowPolicy:{projectId,owner,...(this.s.messages.workflowMessageTemplate?{template}:{})},preview:{title:en?'Enable project auto-continue':'为此项目开启自动接续',fields:[{label:en?'Project':'项目',value:p.name}]},
      execute:(grant,context)=>{
        const latest=choices();
        if(!grant||latest.policy?.id!==grant||!latest.policy.available||!latest.members.some(s=>s.instanceId===owner))throw Error('项目接续授权未确认');
        this.tick();return redraw(context);
      }};
  }
  planToken(w) {return hash([w.id,w.plan.generation??w.data]);}
  cycleSource(w,host) {
    const {plan}=w, i=plan.iteration;
    if(!plan.generation||plan.closure||i?.state!=='limited'||!w.membersValid||!eligibleCoordinator(w.ownerInfo))return;
    const limit=iterationLimit(plan);
    if(limit?.kind!=='rounds'||limit.used!==limit.max||i.round!==limit.max||i.streak>=plan.spec.iteration.confirmations||
      !i.history.every((r,n)=>r.round===n+1&&!r.repeated&&['met','progress'].includes(r.outcome))||
      !plan.steps.every(s=>s.attempts.at(-1)?.review?.decision==='accepted'))return;
    const source=this.planToken(w);
    if(this.db.prepare('SELECT 1 FROM review_cycle_claims WHERE source=?').get(source))return;
    const project=host.projects.find(p=>p.id===w.project);
    const members=new Map(host.sessions.filter(s=>project.sessionIds.includes(s.instanceId)&&s.instanceId!==w.owner&&availableWorkflowMember(s)).map(s=>[s.instanceId,s]));
    // Rebuild only the declarative spec. Accepted steps were exempt from the
    // board's write check, but are unstarted again in the new cycle.
    let spec;
    try {spec=normalizePlan(plan.spec,members,true,project.cwd,true);} catch {return;}
    if(hash(spec)!==hash(plan.spec)||spec.steps.some(s=>writeDutyConflict(s,members.get(s.member),project.cwd,spec.writeRoot)))return;
    return {source,spec,members,token:hash([source,w.data,project.cwd])};
  }
  reviewCycle(actionId,input,scope) {
    const {projectId,locale}=scope,t=wording(locale),pending=this.cycleConfirmations;
    const stale=()=>{throw Error(t('审查周期确认已过期或计划已变化，请刷新','Confirmation expired or workflow changed. Refresh and try again.'));};
    const check=()=>{
      if(!projectId||this.stopped||this.fault)stale();
      const host=this.s.host.snapshot();
      const [w]=this.works((id,p)=>p===projectId&&id===input.id,host);
      const candidate=w&&this.cycleSource(w,host);
      if(!candidate||candidate.token!==input.token)stale();
      return {w,...candidate};
    };
    const {w,source,spec}=check(),{confirmations}=spec.iteration;
    const title=t('新建独立审查周期','Create independent review cycle');
    if(actionId==='new-review-cycle')return {execute:()=>{
      check();
      const now=this.now(),nonce=randomUUID(),name=`review-${randomUUID()}`;
      for(const [key,value] of pending)if(value.expires<=now)pending.delete(key);
      pending.set(source,{nonce,name,token:input.token,expires:now+300000});
      return {refresh:false,rows:[],note:`${w.name} → ${name}`,actions:[this.boardBack(scope)],
        form:{action:'confirm-review-cycle',values:{id:w.id,token:input.token,nonce},submit:t('预览并确认','Review and confirm'),
          fields:[{id:'maxRounds',type:'number',value:Math.max(defaultMaxRounds,confirmations),label:t(`新周期轮次上限（至少 ${confirmations} 轮）`,`Round limit for new cycle (minimum ${confirmations})`)}]}};
    }};
    const ticket=pending.get(source),{maxRounds}=input;
    if(actionId!=='confirm-review-cycle'||!hasRound(maxRounds)||maxRounds<confirmations)
      throw Error(t(`轮次上限须为不小于 ${confirmations} 的正安全整数`,`Round limit must be a positive safe integer of at least ${confirmations}.`));
    const verify=(bind=false)=>{
      if(!ticket||ticket!==pending.get(source)||ticket.nonce!==input.nonce||ticket.token!==input.token||this.now()>=ticket.expires)stale();
      // A different limit after the first preview requires a fresh form.
      if(bind)ticket.maxRounds??=maxRounds;
      if(input.maxRounds!==maxRounds||ticket.maxRounds!==maxRounds)stale();
    };
    verify(true);
    const {name}=ticket;
    const effect=t(`从第 1 轮开始，最多 ${maxRounds} 轮，须连续达标 ${confirmations} 次。原计划保持已结束；只复制目标与步骤，不继承证据或审批，不自动接续或派发。`,
      `Start at round 1, up to ${maxRounds} rounds with ${confirmations} consecutive passes required. The original stays ended. Only the goal and steps carry over. No evidence, approvals, automatic continuation or dispatch.`);
    return {preview:{title,fields:[{label:t('原计划','Original workflow'),value:w.name},{label:t('新周期','New cycle'),value:name},
      {label:t('目标','Goal'),value:spec.goal},{label:t('影响','Effect'),value:effect}]},execute:(_grant,context)=>{
      verify();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const current=check();
        verify();
        const target=[w.project,w.owner,name];
        if(this.db.prepare('SELECT 1 FROM work WHERE project=? AND owner=? AND name=?').get(...target)||
          this.db.prepare('SELECT 1 FROM continuation WHERE id=?').get(hash(target)))stale();
        this.db.prepare('INSERT INTO review_cycle_claims VALUES(?)').run(source);
        const next={...current.spec,iteration:{...current.spec.iteration,maxRounds:ticket.maxRounds}};
        recordPlan(this.db,target,next,current.members,{source:w.name,sourceGeneration:w.plan.generation});
        this.db.exec('COMMIT');
      } catch(error) {this.db.exec('ROLLBACK');throw error;}
      pending.delete(source);
      const note=t(`已登记 ${name}，尚未派发。`,`Registered ${name}. Nothing dispatched.`);
      try { return {...this.view(0,{...scope,...context,projectId},false,true),note}; }
      catch { return {refresh:false,rows:[],note:note+t(' 列表刷新失败，请重新打开查看。',' Refresh failed. Reopen the list to check.')}; }
    }};
  }
  closePlan(actionId,input,scope) {
    const {projectId,locale}=scope,en=locale==='en';
    const eligible=()=>{
      if(!projectId||this.stopped)throw Error('工作流不可用');
      const rows=this.works((_id,p)=>p===projectId),w=rows.find(w=>w.id===input.id);
      if(!w||endState(w.plan)||this.planToken(w)!==input.token)throw Error('工作流已变化，请刷新');
      const next=rows.filter(v=>v.owner===w.owner&&v.id!==w.id&&!planClosure(v.plan));
      return {w,next};
    };
    const {w,next}=eligible();
    if(actionId==='choose-successor') {
      if(!next.length)throw Error('没有可接替的计划');
      return {execute:()=>({refresh:false,rows:[],actions:[this.boardBack(scope)],
        ...(scope.viewKey?{heading:en?'Replace workflow':'标记已接替'}:{}),
        note:en?'Keep this plan and its receipts in history without marking it passed.':'保留原步骤和回执，只结束旧计划，不补记为验收通过。',
        form:{action:'supersede-work',values:{id:input.id,token:input.token},submit:en?'Mark replaced':'标记已接替',
          fields:[{id:'successor',label:en?'Replacement workflow':'接替计划',type:'select',value:this.planToken(next[0]),
            options:next.map(v=>({label:v.name,value:this.planToken(v)}))}]}})};
    }
    const replacing=actionId==='supersede-work', successor=replacing?next.find(v=>this.planToken(v)===input.successor):undefined;
    if(replacing&&!successor)throw Error('接替计划已变化');
    const t=wording(locale);
    return { ...(successor?{preview:{title:t('标记工作流已被接替','Mark workflow as replaced'),fields:[
      {label:t('原计划','Original workflow'),value:w.name},{label:t('接替计划','Replacement workflow'),value:successor.name},
      {label:t('影响','Effect'),value:t('停止原计划后续派发并保留其原回执；不会执行或更改接替计划，也不会把原计划记为通过。','The original workflow stops dispatching and keeps its receipts. The replacement is not changed or started, and the original is not marked passed.')},
    ]}}:{}),execute:(_grant,context)=>{
      const {w:current,next}=eligible();
      if(successor&&!next.some(v=>this.planToken(v)===input.successor))throw Error('接替计划已变化');
      if(current.plan.steps.some(s=>s.attempts.some(a=>isUnguardedWorkDispatching(a.id))))throw Error('旧式派发正在提交，请稍后刷新再停止');
      const r=this.records().find(r=>r.id===w.id);
      // Revoke first so a queued wake cannot outlive the closed ledger, even
      // if SQLite then fails. Existing task receipts and reviews stay intact.
      if(r)this.revoke(r);
      const closure={state:successor?'superseded':'stopped',at:this.now(),...(successor?{successor:successor.name}:{})};
      const write=this.db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=? AND data=?');
      const scopeKey=[w.project,w.owner,w.name];
      let closed={...current.plan,closure};
      if(write.run(JSON.stringify(closed),...scopeKey,current.data).changes!==1)throw Error('工作流已变化，接续已撤销；请刷新核对');
      // Stop only work already bound to this plan generation. Native backends
      // may decline a cancel to avoid dropping unrelated queued messages.
      let remaining=0;
      const stop=fn=>{try{if(fn()===false)remaining++;}catch{remaining++;}};
      if(r?.pending)stop(()=>this.s.messages.lookup(r.pending.key)?.state!=='running'||this.s.messages.stopWorkflowWake?.({grantId:r.grantId,key:r.pending.key,owner:w.owner,projectId:w.project})===true);
      for(const s of current.plan.steps) {
        const a=s.attempts.at(-1);
        if(!a||a.review)continue;
        if(s.executor) {
          if(isWorkLocalRunning(a.id))stop(()=>stopWorkLocal(a.id));
          else if(!a.localReceipt)remaining++;
          continue;
        }
        if(!a.taskId&&!a.requestKey) {
          if(a.dispatchPhase!=='prepared')remaining++;
          continue;
        }
        stop(()=>{
          let taskId=a.taskId;
          if(!taskId&&a.requestKey) {
            const found=this.s.collaboration.lookupDispatchReceipt?.({projectId:w.project,owner:w.owner,requestKey:a.requestKey});
            if(found?.state!=='accepted')return a.dispatchPhase==='prepared'&&!isWorkDispatching(a.id)&&(!found||found.state==='not_found');
            if(found.receipt?.sourceId!==w.owner||found.receipt.projectId!==w.project)return false;
            taskId=verifiedDispatchTask(s,a,found.receipt);
          }
          if(!taskId||!a.requestKey) {
            return terminal(this.s.collaboration.snapshot(w.owner).find(t=>t.id===taskId&&t.recipientId===s.member)?.state);
          }
          const result=this.s.collaboration.stopWorkflowTask?.({owner:w.owner,projectId:w.project,recipientId:s.member,requestKey:a.requestKey,taskId});
          return result==='ended'||result==='stopping';
        });
      }
      if(remaining) {
        // Merge on the latest row in case a final receipt was attached while
        // stopping; never replace its evidence with the confirmation snapshot.
        const actual=this.db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get(...scopeKey);
        closed=JSON.parse(actual.data);closed.closure={...closed.closure,unconfirmedStops:remaining};
        write.run(JSON.stringify(closed),...scopeKey,actual.data);
      }
      this.tick();
      const view=this.readProjectView({...scope,...context,projectId});
      const ended=`${endLabel(closure.state,undefined,locale)} · ${w.name}`;
      return {...view,note:[ended,stopWarning(remaining,locale),view.note].filter(Boolean).join('\n')};
    }};
  }
  prepare(actionId,input,scope={}) {
    if(['new-review-cycle','confirm-review-cycle'].includes(actionId))return this.reviewCycle(actionId,input,scope);
    if(actionId==='delete-plans')return this.prepareDelete(input,scope);
    if(['policy-setup','policy-confirm','policy-off'].includes(actionId))return this.projectPolicy(actionId,input,scope);
    if(['stop-work','choose-successor','supersede-work'].includes(actionId))return this.closePlan(actionId,input,scope);
    const page=Number(input.page);
    const inHistory=actionId==='page-history'||(['page','page-prev','page-next','reload-view'].includes(actionId)&&input.list==='history');
    const view=context=>this.view(page,{...scope,...context,projectId:scope.projectId},inHistory,true);
    // Keep 'page' for already-rendered legacy panels.
    if(['page','page-prev','page-next','page-history','page-current','reload-view'].includes(actionId))return {execute:(_grant,context)=>view(context)};
    const check=()=>{
      if(this.fault||this.stopped)throw Error('接续服务不可用');
      const works=this.works(),records=this.records();
      const w=works.find(w=>w.id===input.id&&(!scope.projectId||w.project===scope.projectId)),r=records.find(r=>r.id===input.id);
      if(!w||(r?.epoch??'')!==input.epoch||(actionId==='pause'?!r?.enabled:!w.membersValid))throw Error('工作或配置已变化，请刷新');
      if(actionId==='enable') {
        if(w.plan.reviewCycle)throw Error('独立审查周期不支持自动接续');
        if(!w.writeScopeValid)throw Error('项目根目录或成员工作目录已变化，请重新确认写入范围');
        const ended=endState(w.plan);
        if(ended==='completed')throw Error('本工作流已全部验收，无需接续');
        if(ended)throw Error('迭代已停止，不能恢复原计划的自动接续');
        const {problem}=this.inspect(w);
        if(problem)throw Error(problem.reason);
        const enabled=new Set(records.filter(r=>r.enabled).map(r=>r.id));
        if(works.some(other=>other.owner===w.owner&&other.id!==w.id&&enabled.has(other.id)&&(other.plan.iteration||w.plan.iteration)))
          throw Error('同一协调对话已经有自动接续的计划，请先暂停原计划');
      }
      return {w,r};
    };
    const {w}=check();
    if(actionId==='pause')return {execute:(_grant,context)=>{const {r}=check();this.pause(r,'paused','用户暂停自动接续；当前执行不会被强行中断');return view(context);}};
    if(actionId!=='enable')throw Error('不支持的操作');
    const spec=hash(w.plan.spec),generation=w.plan.generation;
    const selected=this.autoReviews(w);
    const reviews=selected.map(({step:_step,...review})=>review);
    const keys=selected.map(r=>r.requestKey);
    const grant={...(reviews.length?{inlineReviews:reviews}:{}),targetId:w.owner,projectId:w.project,label:`项目接续 · ${w.name}`,template:`工作流 ${w.name} 有待处理状态。先用 project_work_status 核对最新状态，仅推进用户已授权的本工作流。读取实际成果后 review；完成回复不等于验收。失败或不确定结果先核查，不重复运行；存在必须由用户决定的阻塞时记录 blocked 并停止。不要扩大目标或自动新建工作流。\n变化提示（以工具读取为准）：\n{{changes}}`,variables:['changes'],minIntervalMs:30000,maxRuns:64,expiresAt:this.now()+7*86400000,pauseOnStop:true,recoverQueued:true};
    const t=wording(scope.locale);
    return {authorization:grant,preview:{title:t('开启工作流自动接续','Enable workflow auto-continue'),fields:[
      {label:t('工作目标','Goal'),value:w.plan.goal},
      {label:t('接续方式','How it works'),value:t('只在协调对话空闲时处理新交付或就绪步骤；最多64次，7天有效。无进展、运行异常或用户停止时暂停。不自动批准工具操作。','Nudge the coordinator when idle to review new deliveries or ready steps. Up to 64 reminders over 7 days. Pauses on no progress, errors or a user stop. Tool approvals do not change.')},
      ...(reviews.length?[{label:t('自动派发文字评审','Automatic text review'),value:t(`依赖验收后直接向已授权的文字评审成员发送下列 ${reviews.length} 项原文，每项只发一次；不追加文件、历史或交付物，不自动验收。`,`After prerequisite reviews pass, each of the ${reviews.length} original texts below is sent once to its authorized reviewer. No files, history or results are attached, and nothing is accepted automatically.`)}]:[])]},execute:(grantId,context)=>{
      const latest=check();if(latest.w.plan.generation!==generation||hash(latest.w.plan.spec)!==spec||(keys.length&&hash(this.autoReviews(latest.w).map(r=>r.requestKey))!==hash(keys)))throw Error('工作范围或文字评审步骤已变化，请重新确认');
      if(latest.r?.pending&&this.s.messages.lookup(latest.r.pending.key)?.state==='running')throw Error('上一轮接续尚在运行，请稍后恢复');
      if(latest.r)this.s.messages.revoke(latest.r.grantId);
      this.save({id:w.id,spec,enabled:true,grantId,epoch:randomUUID(),seq:0,state:'ready',reason:'',pending:null,autoKeys:keys});
      this.tick(); // An explicitly approved enable action, not a panel read.
      return view(context);
    }};
  }
  // Mobile sees only a shared coordinator's ledger summary, never the desktop
  // control panel. Reading this projection must not tick the scheduler, recover
  // receipts, or expose goals, review text, paths or grants.
  mobileProgress(project,owner,list='current',page=0) {
    if(!this.mobileOwner(project,owner))throw Error('该项目协调对话已不可用');
    if(!['current','ended'].includes(list)||!Number.isSafeInteger(page)||page<0)throw Error('无效的进度页');
    const limit=24, selected=[];let current=0,ended=0;
    const automation=this.fault?null:this.db.prepare('SELECT data FROM continuation WHERE id=?');
    const recordsById=new Map();
    // Some supported Electron releases predate StatementSync.iterate().
    const query=this.db.prepare('SELECT rowid,name,data FROM work WHERE project=? AND owner=? AND rowid<? ORDER BY rowid DESC LIMIT 24');
    function *records(){let before=Number.MAX_SAFE_INTEGER;for(;;){const rows=query.all(project,owner,before);yield*rows;if(rows.length<limit)return;before=rows.at(-1).rowid;}}
    for(const r of records()) {
      const p=JSON.parse(r.data),outcome=endState(p),index=outcome?ended++:current++;
      if(!!outcome!==(list==='ended')||Math.floor(index/limit)!==page)continue;
      const i=displayIteration(p), decisions=p.steps.map(s=>s.attempts.at(-1)?.review?.decision);
      const id=hash([project,owner,r.name]);
      // This resource is shared only as its coordinator. Do not infer sharing
      // of a member from project membership or emit any approval identifiers.
      const row=outcome?undefined:automation?.get(id);
      const grant=row?this.visibleContinuation(JSON.parse(row.data)):null;
      if(grant?.enabled)recordsById.set(id,grant);
      const blocked=decisions.includes('blocked'), revising=decisions.includes('revise');
      selected.push({work:{id,project,owner,plan:p},iteration:i,outcome,pending:!outcome&&!blocked&&!revising,row:{title:r.name,
        status:endLabel(outcome,i)??(outcome==='limited'?limitReason(i):outcome==='stalled'?'迭代已停止，无新进展':
          outcome==='completed'?'已完成':blocked?'验收阻塞':revising?'等待返工':'当前计划'),
        statusTone:outcome==='completed'?'success':outcome==='limited'||outcome==='stalled'||(!outcome&&(blocked||revising))?'attention':'neutral',
        detail:[`已验收步骤 ${decisions.filter(x=>x==='accepted').length}/${p.steps.length}`,!outcome&&`自动接续：${this.fault?'不可用':continuationStatus(grant)}`].filter(Boolean).join('\n'),actions:[]}});
    }
    const count=list==='ended'?ended:current, nav=(label,target,p=0)=>action('browse',label,{list:target,page:String(p)});
    const actions=[list==='ended'?nav(`返回当前（${current}）`,'current'):nav(`已结束（${ended}）`,'ended')];
    if(page>0)actions.push(nav('上一页',list,Math.min(page-1,Math.max(0,Math.ceil(count/limit)-1))));
    if((page+1)*limit<count)actions.push(nav('下一页',list,page+1));
    actions.push(nav('刷新',list,page));
    const facts=this.fault?new Map():this.workflowFacts(selected.map(({work})=>work),new Map(),true,recordsById);
    const rows=selected.map(({work,row,pending,iteration,outcome})=>{
      const fact=facts.get(work.id);
      const progress=fact?.memberProgress;
      if(iteration)row.detail=[roundSummary(iteration,outcome,'zh',progress?.failed),row.detail].filter(Boolean).join('\n');
      if(fact?.request?.conversationId===owner) {
        row.status='需在桌面确认';row.statusTone='attention';
      } else if(pending) {
        if(progress?.running) {row.status='成员正在执行';row.statusTone='active';}
        else if(progress?.queued)row.status='成员任务排队中';
        else if(progress?.review)row.status='待协调验收';
        else if(progress?.check) {row.status='任务结果待核对';row.statusTone='attention';}
        else if(fact?.running) {
          // Running includes results awaiting review; executing is live work.
          const localReview=!fact.executing&&work.plan.steps.some(step=>{
            const a=step.attempts.at(-1);
            return step.executor&&!a?.review&&a?.localReceipt?.state==='completed';
          });
          if(localReview)row.status='待协调验收';
          else {row.status='进行中';row.statusTone='active';}
        }
      }
      if(progress) {
        const details=[[progress.running,'成员正在执行'],[progress.queued,'成员任务排队中'],
          [progress.review,'待协调验收'],[progress.check,'任务结果待核对']].filter(([n])=>n);
        if(details.length>1||details.some(([n,label])=>n>1||label!==row.status))
          row.detail+='\n'+details.map(([n,label])=>`${n} 项${label}`).join(' · ');
      }
      return row;
    });
    const notice=this.fault?'自动接续不可用，仅可查看进度':undefined;
    return {refresh:false,title:'工作流',note:`${list==='ended'?'已结束':'当前计划'} · ${count} 项`+(selected.length?'':count?' · 此页已变化':' · 暂无记录')+(notice?` · ${notice}`:''),rows,actions,
      progressPage:{current,ended,...(!selected.length?{empty:count?'changed':'empty'}:{}),...(notice?{notice}:{})}};
  }
  mobileOwner(project,owner) {
    // The scheduler can stop while the durable ledger remains readable.
    // Keep the live project/owner check independent of automation state.
    if(this.stopped)return null;
    const snapshot=this.s.host.snapshot();
    return snapshot.projects.some(p=>p.id===project&&p.sessionIds.includes(owner))&&snapshot.sessions.some(s=>s.instanceId===owner&&s.kind==='agent'&&!s.readOnlyContext&&!s.projectWorker)?owner:null;
  }
  syncMobileResources() {
    if(!this.s.interactions||this.stopped)return;
    // Plans are created by other SQLite connections. Idle polling only reads
    // data_version; the discovery query uses the (project,owner,name) index.
    const version=this.db.prepare('PRAGMA data_version').get().data_version;
    if(this.mobileVersion===version)return;
    const live=new Set(); this.mobileResources??=new Map();
    for(const {project,owner} of this.db.prepare('SELECT DISTINCT project,owner FROM work').all()) {
      const id=`progress-${project}-${owner}`;
      if(!/^[a-z0-9-]{1,80}$/.test(id)||!/^[a-f0-9]{4,32}$/.test(owner))continue;
      live.add(id);if(this.mobileResources.has(id))continue;
      this.mobileResources.set(id,this.s.interactions.register(id,{
        remote:{conversationId:()=>this.mobileOwner(project,owner),actions:['browse'],placement:{kind:'project-progress',projectId:project}},
        view:()=>this.mobileProgress(project,owner),
        prepare:(a,v)=>{if(a!=='browse'||!v||Object.keys(v).some(k=>!['page','list'].includes(k))||!['current','ended'].includes(v.list)||typeof v.page!=='string'||!/^\d{1,9}$/.test(v.page))throw Error('仅支持浏览进度');return {execute:()=>this.mobileProgress(project,owner,v.list,Number(v.page))};},
      }));
    }
    for(const [id,dispose] of this.mobileResources)if(!live.has(id)){dispose();this.mobileResources.delete(id);}
    this.mobileVersion=version;
  }
  start() {
    this.dispose=this.s.collaboration.subscribe(()=>this.tick());
    const poll=()=>{
      this.tick();
      // Discovery is optional: failure must not crash the host or stop desktop work.
      try {this.syncMobileResources();this.mobileError=null;} catch(e) {
        if(this.mobileError!==String(e))console.warn('Project progress discovery unavailable:',String(e));
        this.mobileError=String(e);
      }
    };
    this.timer=setInterval(poll,2000);this.timer.unref?.();poll();
  }
  stop() {if(this.stopped)return;this.stopped=true;clearInterval(this.timer);this.dispose?.();for(const dispose of this.mobileResources?.values()??[])dispose();this.db.close();}
}
export default function activate(ctx) {
  const runtime=new Continuation(ctx.services);
  // Preserve the original resource for older clients and existing references.
  const legacy=ctx.services.interactions.register('continuation',{view:()=>runtime.view(0,{},false,true),prepare:(a,v)=>runtime.prepare(a,v)});
  const progress=ctx.services.interactions.register('ashub-project-progress',{
    projectScoped:true,placement:'project-progress',view:context=>runtime.readProjectView(context),prepare:(a,v,context)=>runtime.prepare(a,v,context),
  });
  ctx.onDispose(()=>{progress();legacy();runtime.stop();});runtime.start();
}
