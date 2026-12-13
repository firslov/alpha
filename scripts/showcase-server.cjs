// Current desktop UI with disposable demo data. No personal profile or model calls.
// Build first, then SHOWCASE_LANG=en|zh node scripts/showcase-server.cjs.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { env, Bridge, root, fs, path } = require('../tests/harness.cjs');
const { installProjectFixture } = require('../tests/project-package-fixture.cjs');
const language = process.env.SHOWCASE_LANG === 'en' ? 'en' : 'zh';
const text = (zh, en) => language === 'zh' ? zh : en;
const modules = {}, e = env({ modules, globals: { setTimeout, clearTimeout, setInterval, clearInterval, Date } });
process.env.AGENT_SH_HOME = e.dir;
const settings = { providers: { demo: { models: ['DeepSeek V4 Flash'] } }, defaultProvider: 'demo' };
e.settings.getSettings = () => settings;
e.auth.listAllProviders = () => [{ id: 'demo', name: 'Demo', configured: true }];
fs.writeFileSync(path.join(e.dir, 'settings.json'), JSON.stringify(settings));
installProjectFixture(path.join(e.dir, 'extensions', 'project-management'));
const cwd = name => path.join(e.dir, name);
const file = (name, content) => {
  const target = path.join(cwd('atlas'), name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};
const planText = text(`# Atlas 发布清单

## 首版交付

- 在一个项目中组织产品、开发和复核对话。
- 回归登录恢复与未发送草稿。
- 两轮验收达标后整理交付。
`, `# Atlas launch checklist

- Keep product, development and review in one project.
- Verify session recovery and unsent drafts.
- Prepare delivery after two accepted rounds.
`);
file('docs/launch-plan.md', planText);
file('docs/review-notes.md', '# Review notes\n');
file('src/session.ts', 'export function keepDraft(draft: string) {\n  return { draft, restored: true };\n}\n');
file('tests/session.test.ts', '// Test recovery with synthetic input only.\n');
file('README.md', '# Atlas\n\nA sample product workspace.\n');
for (const name of ['research', 'design']) fs.mkdirSync(cwd(name));

const launch = text('Atlas 产品发布', 'Atlas launch');
const titles = text(['发布协调', '产品规划', '应用开发', '交付复核', '访谈归纳', '视觉探索'],
  ['Launch coordination', 'Product planning', 'App development', 'Delivery review', 'Interview notes', 'Visual exploration']);
const planName = text('发布前回归验收', 'Pre-release acceptance');
const previous = text('首版范围确认', 'Scope sign-off');
const goal = text('核对登录恢复、草稿保留与发布文件，连续两轮达标后结束。',
  'Verify session recovery, draft preservation and release files. Stop after two consecutive passes.');
const replies = text([
  ['为 Atlas 安排上线准备。把产品、开发和复核分开推进，连续两轮验收通过再交付。',
    '## Atlas 上线准备\n\n已把交付拆成三个步骤。成员保留独立上下文，验收结论在同一个项目里汇总。\n\n| 步骤 | 负责对话 | 当前状态 |\n| --- | --- | --- |\n| 确认首版范围 | 产品规划 | 已验收 |\n| 核查登录和草稿恢复 | 应用开发 | 正在执行 |\n| 按发布清单复核 | 交付复核 | 等待前序验收 |\n\n### 怎么判断可以交付？\n\n先核查每步的产物与证据，再结算这一轮。**连续两轮达标**才结束；最多四轮。\n\n范围、验收条件和文件索引见 [Atlas 发布清单](docs/launch-plan.md)。'],
  ['用一句话概括首版范围，保留明确的验收标准。', '## 首版范围\n\n使用三个独立成员和一个协调对话，交付可核查的发布清单。'],
  ['复核会话恢复场景，保留尚未发送的草稿。', '## 登录恢复检查\n\n**不丢草稿。** 过期后返回重新登录入口；恢复会话时仍能看到先前内容。\n\n| 测试场景 | 预期结果 |\n| --- | --- |\n| 正常恢复 | 回到原会话 |\n| 登录过期 | 提供重新登录入口 |\n| 尚未发送 | 保留原草稿 |\n\n检查记录整理在 [复核笔记](docs/review-notes.md)。'],
  ['对照发布清单确认验收范围。', '### 等待复核\n\n核对已有证据；不会把成员结束当成验收通过。'],
], [
  ['Plan the Atlas launch across product, development and review. Ship only after two consecutive accepted rounds.',
    '## Preparing Atlas for launch\n\nThree steps, with a separate conversation for each role and one place to review the evidence.\n\n| Step | Conversation | State |\n| --- | --- | --- |\n| Define the first release | Product planning | Accepted |\n| Verify recovery and drafts | App development | Running |\n| Review the release checklist | Delivery review | Waiting for acceptance |\n\n### What counts as ready?\n\nReview each deliverable before settling its round. Stop after **two consecutive passes**, within four rounds.\n\nSee the [Atlas launch checklist](docs/launch-plan.md) for scope, evidence and files.'],
  ['Summarize the initial scope.', '## First release\n\nThree focused members and one coordinator prepare a verifiable release checklist.'],
  ['Check session recovery and preserve unsent drafts.', '## Session recovery\n\nExpired sessions return to sign-in without losing the draft. See the [review notes](docs/review-notes.md).'],
  ['Review the release checklist.', '### Ready to review\n\nVerify the evidence; a completed task is not an accepted step.'],
]);

class Demo extends Bridge {
  constructor(options) { super(options); this.backendId = 'ash'; this.supportsCwdChange = true; }
  async ready() { this.emit('event', { name: 'agent:info', payload: { name: 'ash', model: 'DeepSeek V4 Flash', provider: 'demo', contextWindow: 128000, modalities: ['text','image'] } }); }
  getModels() { return { models: [{ model: 'DeepSeek V4 Flash', provider: 'demo', modalities: ['text','image'] }], active: null }; }
  getProviderCatalog() { return { providers: [{ name: 'demo', models: [{ id: 'DeepSeek V4 Flash' }] }] }; }
  async submit() { throw Error('The capture fixture never submits a live request'); }
}
function seedConversation(bridge, [query, reply], tools) {
  const frame = (name, payload = {}) => bridge.emit('event', { name, payload });
  bridge.messages = [{ role: 'user', content: query }, { role: 'assistant', content: reply }];
  frame('agent:query', { query }); frame('agent:processing-start');
  if (tools) for (const [toolCallId, resource, result] of [['read-plan', 'docs/launch-plan.md', planText], ['read-tests', 'tests/session.test.ts', '// Session recovery checks']]) {
    frame('agent:tool-started', { toolCallId, name: 'read_file', kind: 'read', rawInput: { path: resource } });
    frame('agent:tool-completed', { toolCallId, name: 'read_file', kind: 'read', rawOutput: result, exitCode: 0 });
  }
  frame('agent:response-segment', { text: reply }); frame('agent:response-done'); frame('agent:processing-done');
}

(async () => {
  let collaboration;
  const original = e.load('src/collaboration.ts');
  modules['./collaboration.js'] = { ...original, CollaborationTasks: class extends original.CollaborationTasks {
    constructor(...args) { super(...args); collaboration = this; }
  } };
  modules['./extensions/installed.js'] = await import('../dist/extensions/installed.js');
  const bridges = [], app = e.hub().startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'),
    makeBridge: options => { const bridge = new Demo(options); bridges.push(bridge); return bridge; } });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => app.shutdown().then(() => process.exit(0), error => { console.error(error); process.exit(1); }));
  try {
    if (!app.server.listening) await once(app.server, 'listening');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const api = async (route, data) => {
      const response = await fetch(base + route, data === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      assert(response.ok, `${route} (${response.status}): ${response.ok ? '' : await response.text()}`);
      return response.json();
    };
    const ids = [];
    for (const [i, title] of titles.entries()) {
      const { instanceId } = await api('/sessions', { cwd: cwd(i < 4 ? 'atlas' : i === 4 ? 'research' : 'design'), kind: 'agent' });
      ids.push(instanceId);
      await api(`/${instanceId}/title`, { title });
      if (replies[i]) seedConversation(bridges[i], replies[i], i === 2);
    }
    const add = async (name, directory, ids) => (await api('/api/projects', { action: 'create', cwd: cwd(directory), name, add: ids })).find(p => p.name === name);
    await add(text('用户研究', 'User research'), 'research', [ids[4]]);
    await add(text('设计笔记', 'Design notes'), 'design', [ids[5]]);
    const project = await add(launch, 'atlas', ids.slice(0, 4));
    await api('/api/projects', { action: 'pin', id: project.id, sessionId: ids[0], pinned: true });
    let feature;
    for (let i = 0; i < 100; i++) {
      feature = (await api('/api/extensions')).features.find(f => f.name === '项目管理');
      if (feature?.state === 'active') break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(feature?.state, 'active', JSON.stringify(feature));
    const db = new DatabaseSync(path.join(e.dir, 'hub-sessions', 'plugin-data', encodeURIComponent(feature.pluginId), 'work.sqlite'));
    try {
      const task = collaboration.create(ids[0], ids[2], goal, goal);
      collaboration.start(task.id);
      const insert = db.prepare('INSERT INTO work VALUES (?,?,?,?)');
      const settled = { id: 'demo-accepted', review: { decision: 'accepted' } };
      const scope = { id: 'scope', member: ids[1], dependsOn: [], attempts: [settled] };
      const previousGoal = text('确认本次交付的功能边界，并核对发布清单。', 'Agree on the initial scope and verify the release checklist.');
      insert.run(project.id, ids[0], previous, JSON.stringify({ generation: randomUUID(), goal: previousGoal,
        spec: { goal: previousGoal, iteration: { reviewStep: 'scope', maxRounds: 4, confirmations: 2 } },
        iteration: { round: 2, streak: 2, state: 'completed', history: [{ round: 1, outcome: 'met' }, { round: 2, outcome: 'met' }] },
        steps: [scope] }));
      insert.run(project.id, ids[0], planName, JSON.stringify({ generation: randomUUID(), goal,
        spec: { goal, iteration: { reviewStep: 'review', maxRounds: 4, confirmations: 2 } },
        iteration: { round: 2, streak: 1, state: 'active', history: [{ round: 1, outcome: 'met' }] },
        steps: [scope, { id: 'recovery', member: ids[2], dependsOn: ['scope'], attempts: [{ id: 'demo-running', taskId: task.id }] },
          { id: 'review', member: ids[3], dependsOn: ['recovery'], attempts: [] }] }));
    } finally { db.close(); }
    console.log(JSON.stringify({ language, url: base + '/' + ids[0] + '/', ids, project: project.id, planName, previous }));
  } catch (error) { await app.shutdown(); throw error; }
})().catch(error => { console.error(error); process.exitCode = 1; });
