import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Scheduler } from '../app.mjs';
import activate from '../application.mjs';
import manifest from '../ashub-plugin.json' with { type: 'json' };
const { default: activateSession } = await import('../' + manifest.entries.session);

test('manual upgrades retain the original app.mjs installation identity', () => {
    assert.equal(manifest.entries.session, 'app.mjs');
});

test('equivalent time zones do not create duplicate deliveries', t => {
    const { s } = fixture(t);
    s.prepare('save', input).execute('first');
    assert.throws(() => s.prepare('save', { ...input, timezone: 'asia/shanghai' }), /已有相同/);
    s.prepare('save', { ...input, timezone: 'Asia/Tokyo' }).execute('second');
    assert.equal(s.state.jobs.length, 2);
});
import { normalize, nextTime, localInstant, timeText } from '../schedule.mjs';
const input = { title: 'Review', targetId: 'a', message: 'Review {{scheduled_date}}', timezone: 'Asia/Shanghai', cadence: 'daily', time: '09:00', missed: 'skip', graceMinutes: 30 };
const at = v => Date.parse(v);
const invoke = 'ashub:resource:invoke';

test('resume rejects duplicate deliveries before and after confirmation', t => {
    const { s } = fixture(t);
    s.prepare('save', input).execute('first');
    const job = s.state.jobs[0];
    s.prepare('pause', { id: job.id, revision: job.revision }).execute();
    const paused = { id: job.id, revision: job.revision };
    const resume = s.prepare('resume', paused);
    s.prepare('save', input).execute('second');
    assert.throws(() => resume.execute('replacement'), /已有相同/);
    assert.throws(() => s.prepare('resume', paused), /已有相同/);
    assert.equal(job.enabled, false);
    assert.equal(job.revision, paused.revision);
    assert.equal(s.state.jobs[1].grantId, 'second');
});

test('session edits recheck duplicate deliveries after confirmation and preserve original grant', t => {
    const { s } = fixture(t);
    s.prepare('save', input).execute('first');
    const job = s.state.jobs[0];
    const patch = { id: job.id, revision: job.revision, time: '10:00' };
    const edit = s.sessionPlan('a', 'update', patch);
    s.prepare('save', { ...input, time: patch.time }).execute('second');
    assert.throws(() => edit.execute('replacement'), /已有相同/);
    assert.throws(() => s.sessionPlan('a', 'update', patch), /已有相同/);
    assert.equal(s.state.jobs[0].grantId, 'first');
    assert.equal(s.state.jobs[0].config.time, input.time);
});
const daily = { title: 'Review', message: 'Check rows', cadence: 'daily', time: '09:00', timezone: 'Asia/Shanghai' };
function session(call, list = () => [invoke]) {
    let tool;
    activateSession({ agent: { registerTool: t => { if (t.name === 'scheduled_task_create') { assert(!tool); tool = t; } } }, list, call });
    return tool;
}

test('session create delegates each authorization to the host and binds only its conversation', async t => {
    const f = fixture(t), dispose = [];
    let resource, auto = false, allow = false, prompts = 0;
    const grants = [];
    f.services.host.snapshot = () => ({ sessions: ['a', 'b'].map(instanceId => ({ instanceId, kind: 'agent' })) });
    activate({ services: { ...f.services, dataDirectory: path.dirname(f.file), interactions: {
        register: (id, entry) => { assert.equal(id, 'tasks'); resource = entry; return () => {}; },
    } }, onDispose: fn => dispose.push(fn) });
    t.after(() => dispose.forEach(fn => fn()));
    assert.equal(resource.sessionCreate, 'save');
    // This stub owns policy and the destination, like the host; the session cannot set either.
    const bind = targetId => session(async (name, { resource: id, action, values, signal }) => {
        assert.equal(name, invoke); assert.equal(id, 'tasks'); assert.equal(action, resource.sessionCreate);
        for (const key of ['id', 'revision', 'targetId', 'autoApproveMessage']) assert(!Object.hasOwn(values, key));
        const plan = resource.prepare(action, { ...values, targetId });
        assert.equal(plan.autoApproveMessage, true); assert.equal(plan.authorization.targetId, targetId);
        if (!auto) { prompts++; if (!allow) throw Error('denied'); }
        signal?.throwIfAborted();
        grants.push(plan.authorization); plan.execute(`synthetic-${grants.length}`);
        return { created: true, view: 'must not leak other tasks' };
    });
    const a = bind('a'), b = bind('b');
    assert.equal(a.name, 'scheduled_task_create'); assert.equal(a.readOnly, false);
    assert.equal((await a.execute(daily)).isError, true); assert(!fs.existsSync(f.file));
    auto = true;
    for (const tool of [a, b]) {
        const result = await tool.execute(daily);
        assert.equal(result.exitCode, 0); assert.equal(JSON.parse(result.content).created, true);
        assert.doesNotMatch(result.content, /must not leak/);
    }
    assert.equal(prompts, 1);
    const once = { title: 'Once', message: 'Check once', cadence: 'once', onceAt: '2099-01-01 12:00' };
    auto = false;
    assert.equal((await b.execute(once)).isError, true); assert.equal(prompts, 2);
    allow = true;
    assert.equal((await a.execute(once)).exitCode, 0); assert.equal(prompts, 3);
    assert.deepEqual(grants.map(g => [g.targetId, g.maxRuns]), [['a', undefined], ['b', undefined], ['a', 1]]);
    const loaded = new Scheduler(f.services, { file: f.file });
    assert.equal(loaded.state.jobs.length, 3); assert.equal(f.calls.length, 0);
    assert.throws(() => loaded.prepare('save', { ...daily, targetId: 'a' }), /已有相同/);
});

test('disabled, aborted, unknown, malformed and concurrent session requests fail closed', async () => {
    let calls = 0, enabled = false;
    const list = () => enabled ? [invoke] : [];
    assert.equal(session(() => assert.fail(), list), undefined);
    enabled = true;
    const gate = Promise.withResolvers(), tool = session(() => { calls++; return gate.promise; }, list);
    enabled = false; assert.equal((await tool.execute(daily)).isError, true); enabled = true;
    assert.equal((await tool.execute(daily, undefined, { signal: AbortSignal.abort() })).isError, true);
    for (const patch of [{ id: 'a' }, { revision: 'x' }, { targetId: 'b' }, { autoApproveMessage: true },
        { cadence: 'weekly' }, { weekday: 1 }, { time: '' }, { cadence: 'interval', intervalMinutes: 1 }])
        assert.equal((await tool.execute({ ...daily, ...patch })).isError, true);
    assert.equal(calls, 0);
    const first = tool.execute(daily);
    assert.equal((await tool.execute({ ...daily })).isError, true);
    gate.resolve({}); assert.equal((await first).isError, true); assert.equal(calls, 1);
});

test('pending creates require a grant, an active target and an unclaimed schedule at commit', t => {
    const f = fixture(t), config = { ...input, cadence: 'interval', intervalMinutes: 5 };
    const first = f.s.prepare('save', config);
    assert.throws(() => first.execute(), /授权/);
    f.available(false); assert.throws(() => first.execute('gone'), /不可用/); f.available(true);
    assert(!fs.existsSync(f.file));
    f.time(f.now() + 1000);
    const second = f.s.prepare('save', config);
    first.execute('first');
    assert.throws(() => second.execute('duplicate'), /已有相同/);
    const stale = f.s.prepare('save', input); f.s.stop();
    assert.throws(() => stale.execute('disabled'), /调度已停止/);
    assert.equal(f.s.state.jobs.length, 1); assert.equal(f.calls.length, 0);
});
test('daily, weekdays, weekly and anchored interval calculate actual local time', () => {
    const now = at('2026-10-30T02:00:00Z');
    assert.equal(timeText(nextTime(normalize(input, now), now), input.timezone), '2026-10-31 09:00');
    assert.equal(timeText(nextTime(normalize({ ...input, cadence: 'weekdays' }, now), now), input.timezone), '2026-11-02 09:00');
    assert.equal(timeText(nextTime(normalize({ ...input, cadence: 'weekly', weekday: 1 }, now), now), input.timezone), '2026-11-02 09:00');
    for (const weekday of ['', ' ', null, false])
        assert.throws(() => normalize({ ...input, cadence: 'weekly', weekday }, now), /请选择星期/);
    assert.equal(normalize({ ...input, cadence:'weekly', weekday:'0' }, now).weekday, 0);
    const s = normalize({ ...input, cadence: 'interval', intervalMinutes: 5 }, now);
    assert.equal(nextTime(s, now + 12 * 60000), now + 15 * 60000);
});
test('DST missing local time is skipped, repeated hour executes only once', () => {
    const s = { ...input, timezone: 'America/New_York', time: '02:30', cadence: 'weekly', weekday: 0 };
    const now = at('2026-03-02T15:00:00Z');
    assert.equal(timeText(nextTime(s, now), s.timezone), '2026-03-15 02:30');
    assert.throws(() => localInstant('2026-03-08 02:30', s.timezone), /不存在/);
    const first = localInstant('2026-11-01 01:30', s.timezone);
    assert.equal(first, at('2026-11-01T05:30:00Z'));
    assert.equal(timeText(nextTime({ ...s, cadence: 'daily', time: '01:30' }, first), s.timezone), '2026-11-02 01:30');
});
test('invalid schedule and unsupported variables reject before approval', () => {
    const now = at('2026-11-01T00:00:00Z');
    for (const patch of [{ time: '25:00' }, { timezone: 'Fake/Zone' }, { message: '{{unknown}}' }, { graceMinutes: 0 }, { cadence: 'interval', intervalMinutes: 1 }, { cadence: 'once', onceAt: '2026-02-30 09:00' }, { until: '2026-11-01 09:00' }])
        assert.throws(() => normalize({ ...input, ...patch }, now));
});
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-scheduler-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let now = at('2026-11-01T00:59:00Z'), available = true;
    const calls = [], receipts = new Map(), revoked = [];
    const services = { host: { snapshot: () => ({ sessions: available ? [{ instanceId: 'a', title: 'Review', kind: 'agent' }] : [] }) }, messages: { submit(v) { calls.push(v); const r = { id: v.key, state: 'queued' }; receipts.set(v.key, r); return r; }, lookup: key => receipts.get(key), status: id => receipts.get(id), revoke: id => revoked.push(id) } };
    const file = path.join(dir, 'tasks.json'), s = new Scheduler(services, { file, now: () => now });
    const create = (patch = {}) => { const p = s.prepare('save', { ...input, ...patch }); assert(p.authorization); assert.equal(s.state.jobs.length, 0); p.execute('approved'); return s.state.jobs[0]; };
    return { s, create, calls, receipts, revoked, services, file, time: v => now = v, available: v => available = v, now: () => now };
}
test('prepare is inert, approved schedule submits once, active run blocks overlapping rounds', t => {
    const f = fixture(t), j = f.create();
    f.time(at('2026-11-01T01:00:00Z'));
    f.s.tick();
    f.s.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].values.scheduled_date, '2026-11-01');
    f.time(at('2026-11-02T01:00:00Z'));
    f.s.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(j.runs[0].state, 'skipped');
    f.receipts.get(f.calls[0].key).state = 'completed';
    f.time(at('2026-11-03T01:00:00Z'));
    f.s.tick();
    assert.equal(f.calls.length, 2);
});
test('editing a time zone preserves the original scheduled date in history across reloads', t => {
    const f = fixture(t), j = f.create();
    f.time(j.nextAt); f.s.tick();
    const scheduled = f.calls[0].values.scheduled_time;
    assert.equal(scheduled, '2026-11-01 09:00');
    f.receipts.get(f.calls[0].key).state = 'completed';
    f.s.prepare('save', { ...input, id: j.id, revision: j.revision, timezone: 'America/New_York' }).execute('edited');
    const changed = f.s.state.jobs[0];
    f.time(changed.nextAt); f.s.tick();
    const loaded = new Scheduler(f.services, { file: f.file, now: f.now });
    const rows = loaded.prepare('history', { id: j.id, revision: changed.revision }).execute().rows;
    assert.deepEqual(rows.map(r => r.title), [f.calls[1].values.scheduled_time, scheduled]);
    assert.match(rows[1].detail, /Asia\/Shanghai/);
});

test('restart catchup is opt-in, bounded, and at most one missed round', t => {
    const f = fixture(t), j = f.create({ missed: 'catchup' });
    f.time(at('2026-11-01T01:10:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
    assert.equal(j.nextAt, at('2026-11-02T01:00:00Z'));
    const loaded = new Scheduler(f.services, { file: f.file, now: f.now });
    loaded.tick(true);
    assert.equal(f.calls.length, 1);
    f.time(at('2026-11-03T12:00:00Z'));
    f.receipts.get(f.calls[0].key).state = 'completed';
    loaded.tick(true);
    assert.equal(f.calls.length, 1);
    assert.equal(loaded.state.jobs[0].runs[0].state, 'missed');
});
test('catchup stops at the earlier of the exclusive grant and delivery deadlines', t => {
    for (const [minutes, delay] of [[5, -1], [5, 0], [5, 300000], [30, -1], [30, 0]]) {
        const f = fixture(t), j = f.create({ missed: 'catchup', until: minutes === 5 ? '2026-11-01 09:05' : '2026-11-02 09:05' });
        const deadline = j.nextAt + minutes * 60000;
        f.time(deadline + delay); f.s.tick(true);
        assert.equal(f.calls.length, delay < 0 ? 1 : 0, `deadline ${minutes} min, offset ${delay} ms`);
        if (delay < 0) assert.equal(f.calls[0].expiresAt, deadline);
        else assert.equal(j.runs[0].state, 'missed');
        assert.equal(j.enabled, minutes === 30);
    }
});
test('skip policy never auto-catches a restart and missing target pauses task', t => {
    const f = fixture(t), j = f.create();
    f.time(at('2026-11-01T01:01:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 0);
    assert.equal(j.runs[0].state, 'missed');
    f.available(false);
    f.time(at('2026-11-02T01:00:00Z'));
    f.s.tick();
    assert.equal(j.enabled, false);
    assert.equal(f.calls.length, 0);
});
test('pause cancels grants; stale confirmation cannot recreate or mutate a task', t => {
    const f = fixture(t), j = f.create();
    const old = { id: j.id, revision: j.revision };
    const stale = f.s.prepare('save', { ...input, ...old, title: 'Changed' });
    f.s.prepare('pause', old).execute();
    assert.equal(j.enabled, false);
    assert.deepEqual(f.revoked, ['approved']);
    assert.throws(() => stale.execute('new'), /变化/);
    assert.equal(f.s.state.jobs[0].config.title, 'Review');
});
test('automatic pause invalidates an outstanding edit even if its new time is in the future', t => {
    for (const unavailable of [false, true]) {
        const f = fixture(t), j = f.create();
        const edit = f.s.sessionPlan('a', 'update', { id: j.id, revision: j.revision, time: '10:00' });
        if (unavailable) f.available(false);
        else f.services.messages.submit = () => { throw Error('denied'); };
        f.time(j.nextAt); f.s.tick(); f.available(true);
        assert.equal(j.enabled, false);
        assert.throws(() => edit.execute('edited'), /变化/);
        assert.equal(f.s.state.jobs[0].enabled, false);
    }
});
test('expired confirmation cannot revoke a still-valid previous schedule', t => {
    const f = fixture(t), j = f.create();
    const p = f.s.prepare('save', { ...input, id: j.id, revision: j.revision });
    f.time(at('2026-11-01T01:01:00Z'));
    assert.throws(() => p.execute('new'), /过去/);
    assert.deepEqual(f.revoked, []);
});
test('manual submit failure preserves schedule', t => {
    const f = fixture(t), j = f.create(), next = j.nextAt;
    const submit = f.services.messages.submit;
    f.services.messages.submit = () => { throw Error('denied'); };
    f.s.prepare('run', { id: j.id, revision: j.revision }).execute('manual');
    assert.equal(j.runs[0].state, 'failed');
    assert.match(j.runs[0].error, /denied/);
    assert.equal(j.enabled, true);
    assert.equal(j.nextAt, next);
    f.services.messages.submit = submit;
    f.time(next);
    f.s.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].grantId, 'approved');
});
test('manual run is separately approved, leaves schedule intact and rejects overlap', t => {
    const f = fixture(t), j = f.create(), next = j.nextAt;
    const p = f.s.prepare('run', { id: j.id, revision: j.revision });
    assert.equal(p.authorization.maxRuns, 1);
    assert.equal(f.calls.length, 0);
    p.execute('manual');
    assert.equal(f.calls.length, 1);
    assert.equal(j.nextAt, next);
    assert.throws(() => f.s.prepare('run', { id: j.id, revision: j.revision }), /等待或执行中/);
});
test('missing manual receipt interrupts only the manual run and does not cancel the next scheduled slot', t => {
    const f = fixture(t), j = f.create(), next = j.nextAt;
    f.s.prepare('run', { id: j.id, revision: j.revision }).execute('manual');
    f.receipts.clear(); f.s.sync();
    assert.equal(j.runs[0].state, 'interrupted');
    assert.match(j.runs[0].error, /回执/);
    assert.equal(j.enabled, true);
    assert.equal(j.nextAt, next);
    f.time(next); f.s.tick();
    assert.deepEqual(f.calls.map(c => c.grantId), ['manual', 'approved']);
});
test('manual confirmation rechecks revision after discovering a missing scheduled receipt', t => {
    const f = fixture(t), j = f.create();
    const plan = f.s.prepare('run', { id: j.id, revision: j.revision });
    f.time(j.nextAt); f.s.tick(); f.receipts.clear();
    assert.throws(() => plan.execute('manual'), /变化/);
    assert.equal(j.enabled, false);
    assert.equal(f.calls.length, 1);
});
test('catchup close to the next slot skips the rate-limited slot without disabling the schedule', t => {
    const f = fixture(t), j = f.create({ missed: 'catchup', graceMinutes: 1440 });
    f.time(at('2026-11-02T00:59:50Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
    f.receipts.get(f.calls[0].key).state = 'completed';
    f.time(at('2026-11-02T01:00:00Z'));
    f.s.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(j.enabled, true);
    assert.equal(j.runs[0].state, 'throttled');
});
test('missing active receipt after restart isolates the affected schedule without replay', t => {
    const f = fixture(t), j = f.create();
    f.s.prepare('save', { ...input, time: '09:01' }).execute('second');
    f.time(at('2026-11-01T01:00:00Z'));
    f.s.tick();
    assert.equal(f.calls.length, 1);
    f.receipts.clear();
    f.services.messages.status = () => { throw Error('Delivery unavailable'); };
    const loaded = new Scheduler(f.services, { file: f.file, now: f.now });
    loaded.tick(true);
    f.time(at('2026-11-01T01:01:00Z'));
    loaded.tick();
    assert.equal(loaded.fault, null);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].grantId, 'second');
    const saved = new Scheduler(f.services, { file: f.file, now: f.now }).state.jobs.find(x => x.id === j.id);
    assert.equal(saved.enabled, false);
    assert.equal(saved.runs[0].state, 'interrupted');
    assert.match(saved.error, /回执/);
});

test('crash between durable intent and receipt recording reconciles by stable delivery key', t => {
    const f = fixture(t), j = f.create();
    const key = 'recover';
    j.runs = [{ key, at: f.now(), targetId: 'a', grantId: j.grantId, state: 'submitting' }];
    f.s.save();
    f.receipts.set(key, { id: key, state: 'running' });
    const loaded = new Scheduler(f.services, { file: f.file, now: f.now });
    loaded.tick(true);
    assert.equal(loaded.state.jobs[0].runs[0].receiptId, key);
    assert.equal(loaded.state.jobs[0].runs[0].state, 'running');
    assert.equal(f.calls.length, 0);
});

test('multi-day recovery catches only the latest eligible daily slot', t => {
    const f = fixture(t), j = f.create({ missed: 'catchup' });
    f.time(at('2026-11-03T01:10:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].values.scheduled_date, '2026-11-03');
    assert.equal(j.nextAt, at('2026-11-04T01:00:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
});
test('skip after sleep delivers only the current interval within 15s, never on restart', t => {
    const current = at('2026-11-01T01:05:00Z');
    for (const [delay, restart, expected] of [[0, false, 1], [15000, false, 1], [15001, false, 0], [0, true, 0]]) {
        const f = fixture(t);
        f.time(at('2026-11-01T00:55:00Z'));
        const j = f.create({ cadence: 'interval', intervalMinutes: 5 });
        assert.equal(j.nextAt, current - 300000);
        f.time(current + delay);
        f.s.tick(restart);
        f.s.tick();
        assert.equal(f.calls.length, expected);
        if (expected) assert.equal(j.runs[0].at, current);
        else assert.equal(j.runs[0].state, 'missed');
        assert.equal(j.nextAt, current + 300000);
    }
});
test('panel title edits preserve interval slots; changing the interval starts a new cadence', t => {
    const f = fixture(t), j = f.create({ cadence: 'interval', intervalMinutes: 10 });
    const edit = (job, intervalMinutes) => f.s.prepare('save', { ...input, id: job.id, revision: job.revision,
        title: 'Renamed', cadence: 'interval', intervalMinutes }).execute('edited');
    f.time(j.nextAt - 60000);
    edit(j, 10);
    assert.equal(f.s.state.jobs[0].nextAt, j.nextAt);
    edit(f.s.state.jobs[0], 5);
    assert.equal(f.s.state.jobs[0].nextAt, f.now() + 300000);
});
test('interval recovery uses the latest anchored slot rather than the oldest overdue slot', t => {
    const f = fixture(t), j = f.create({ missed: 'catchup', cadence: 'interval', intervalMinutes: 5, graceMinutes: 2 });
    f.time(at('2026-11-03T01:10:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].values.scheduled_time, '2026-11-03 09:09');
    assert.equal(j.nextAt, at('2026-11-03T01:14:00Z'));
});

test('catchup across the repeated DST hour keeps the original single occurrence', t => {
    const f = fixture(t), j = f.create({ missed: 'catchup', timezone: 'America/New_York', time: '01:30', graceMinutes: 90 });
    f.time(at('2026-11-01T06:40:00Z'));
    f.s.tick(true);
    assert.equal(f.calls.length, 1);
    assert.equal(j.runs[0].at, at('2026-11-01T05:30:00Z'));
    assert.equal(j.nextAt, at('2026-11-02T06:30:00Z'));
    f.time(at('2026-11-01T06:50:00Z'));
    f.s.tick();
    assert.equal(f.calls.length, 1);
});
