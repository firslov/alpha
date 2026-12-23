const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setup, delay } = require('./project-continuation-fixture.cjs');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-project-usage-')));
// Numeric fixtures use a decimal point regardless of the UI translation under test.
app.commandLine.appendSwitch('lang', 'en-US');
app.on('window-all-closed', () => {});
const timeout = setTimeout(() => { console.error('Usage test timeout'); app.exit(1); }, 45000);
app.whenReady().then(async () => {
  const f = await setup();
  const win = new BrowserWindow({ show: false, width: 1024, height: 760,
    webPreferences: { partition: 'usage-test', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  try {
    const cwd = f.e.dir;
    const chat = async () => (await f.api('/sessions', { cwd, kind: 'agent' })).value.instanceId;
    const one = await chat(), two = await chat();
    const create = async (name, add) => (await f.api('/api/projects', { action: 'create', name, cwd, add })).value.find(p => p.name === name).id;
    const a = await create('统计项目', [one, two]), b = await create('Empty', []);
    const counts = (input, output, cached) => ({ input, output, cached });
    const fixture = { projectId: a, members: [
      { id: one, main: counts(100, 10, 40), subagent: counts(20, 2, null), workflow: null, partial: true, reasons:['unreported'] },
      { id: two, main: null, subagent: null, workflow: counts(30, 3, 0), partial: false },
    ], tasks: [{ taskId:'graph-only', memberId:one, work:'alpha', round:1, ...counts(10,1,0) }], models: [] };
    let unexpected = 0;
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/usage') || u.pathname === '/api/balance') {
        if (u.pathname !== '/api/balance' || u.searchParams.get('provider') === 'codex') unexpected++;
        return done({ cancel: true });
      }
      done({ cancel: u.origin !== f.base });
    });
    const js = code => win.webContents.executeJavaScript(code);
    async function wait(code) {
      for (let i = 0; i < 150; i++) { if (await js(code)) return; await delay(30); }
      throw Error('Timeout: ' + code + ' ' + await js('document.querySelector("dialog[open]")?.innerText'));
    }
    await win.loadURL(f.base);
    await js(`(async () => {
      window.language = (await import('/js/i18n.js')).setLang;
      language('zh');
      window.requests = []; window.fixture = ${JSON.stringify(fixture)};
      const real = window.fetch;
      window.balanceCalls = 0;
      window.fetch = async (url, init) => {
        if (String(url).startsWith('/api/balance')) {
          if (String(url).includes('provider=codex')) balanceCalls++;
          return Response.json({ is_available:true, updatedAt:Date.now(), windows:[{seconds:18000,remaining:73},{seconds:604800,remaining:42}] });
        }
        if (!String(url).endsWith('/usage')) return real(url, init);
        requests.push([String(url), init?.method || 'GET']);
        if (window.hold) await new Promise(resolve => window.releaseUsage = resolve);
        if (window.fail) return new Response('', {status:503});
        return Response.json(String(url).includes('${b}/') && !window.wrong ? {projectId:'${b}',members:[]} : fixture);
      };
      (await import('/js/projects.js')).showProjects(true);
    })()`);
    const dialog = `document.querySelector('.project-usage-dialog[open]')`;
    const open = async id => {
      const group = `document.querySelector('[data-project-group="${id}"]')`;
      await wait(`!!${group}?.querySelector('.project-usage')`);
      await js(`{ const group=${group}, toggle=group.querySelector('.project-toggle');
        if(toggle.getAttribute('aria-expanded')==='false') toggle.click();
        group.querySelector('.project-heading .project-more').click(); }`);
      await wait(`${group}.querySelector('.project-usage').offsetWidth>0`);
      await js(`${group}.querySelector('.project-usage').click()`);
    };
    const close = async () => {
      await js(`${dialog}.close()`);
      await wait(`!document.querySelector('.project-usage-dialog')`);
    };
    const expand = async () => {
      await wait(`!!${dialog}?.querySelector('.usage-overview')`);
      await js(`${dialog}.querySelectorAll('.usage-body > details').forEach(d=>d.open=true)`);
      await wait(`[...${dialog}.querySelectorAll('.usage-body > details')].every(d=>d.children.length>1)`);
    };
    const fits = () => js(`[${dialog}, ...${dialog}.querySelectorAll('.usage-body,.usage-body *')].every(e=>e.scrollWidth<=e.clientWidth+1 || getComputedStyle(e).textOverflow==='ellipsis')`);
    await open(a);
    await wait(`!!${dialog}?.querySelector('.usage-overview')`);
    assert.equal(await js(`${dialog}.querySelectorAll('details[open],.usage-row,input').length`), 0);
    const entries = () => js(`[...${dialog}.querySelectorAll('.usage-body > details > summary')].map(e=>e.firstChild.textContent)`);
    assert.deepEqual(await entries(), ['成员用量']);
    assert.match(await js(`${dialog}.innerText`), /非账单/);
    assert.deepEqual(await js(`[...${dialog}.querySelectorAll('.usage-metrics strong')].map(e=>e.textContent)`), ['165','至少 26.66%']);
    assert.match(await js(`${dialog}.querySelector('.usage-legend .usage-subagent').title`), /: 22\n输入: 20\n输出: 2\n缓存: 未知/);
    assert.deepEqual(await js(`[...${dialog}.querySelectorAll('.usage-legend b')].map(e=>e.textContent)`), ['66.7%','13.3%','20%']);
    assert.deepEqual(await js(`[...${dialog}.querySelectorAll('.usage-source-bar span')].map(e=>Math.round(100*e.offsetWidth/e.parentNode.offsetWidth))`), [67,13,20]);
    await expand();
    assert.deepEqual(await js('requests'), [[`/api/projects/${a}/usage`, 'GET']]);
    const text = await js(`${dialog}.innerText`);
    for (const token of ['协作用量', '数据不完整', '部分请求未返回用量', '缓存', one, two, ': 132', ': 33']) assert.ok(text.includes(token), text);
    for (const token of ['主会话','子代理','工作流']) assert.equal(text.split(token).length, 2);
    assert.equal(text.match(/\b165\b/g)?.length, 1);
    assert.deepEqual(await js(`[...${dialog}.querySelectorAll('.usage-row')].map(row=>[...row.children].slice(1).map(c=>c.lastChild.textContent))`),
      [['120','12','至少 40'], ['30','3','0']]);
    assert.match(text, /缓存命中率: 至少 33\.33%/);
    assert.match(text, /缓存命中率: 0%/);
    win.setContentSize(320, 580);
    await wait('innerWidth <= 320');
    for (const lang of ['zh','en']) {
      await js(`language('${lang}')`);
      assert.ok(await fits());
      await expand();
      assert.equal(await js(`[${dialog}, ...${dialog}.querySelectorAll('.usage-body,.usage-section,.usage-row')].every(el=>el.scrollWidth<=el.clientWidth+1)`), true);
    }
    assert.match(await js(`${dialog}.innerText`), /Collaboration usage[\s\S]*At least 40/);
    await close();
    const longId = 'task-' + 'x'.repeat(96);
    const models = [
      { provider:'api', model:longId, ...counts(100,10,40) },
      { provider:'other', model:longId, ...counts(20,2,null) },
      { provider:'codex', model:'gpt', ...counts(30,3,0) },
      { provider:null, model:null, ...counts(0,0,0) },
      { provider:'antigravity', model:'auto', ...counts(22511,439,8815), reasoning:381, cacheWrite:5 },
    ];
    models[1].cachedMin = 6;
    await js(`fixture.models=${JSON.stringify(models)};
      fixture.members[0].subagent={input:15,output:2,cached:null,cachedMin:4};
      fixture.members[1].subagent={input:5,output:0,cached:2}; language('zh')`);
    await open(a);
    await wait(`!!${dialog}?.querySelector('.usage-source-bar')`);
    win.setContentSize(1024, 760);
    await wait('innerWidth >= 1000');
    assert.deepEqual(await entries(), ['成员用量','模型与费用']);
    assert.equal(await js(`${dialog}.querySelectorAll('.usage-row,.usage-model,input').length`), 0);
    win.setContentSize(320, 580);
    await wait('innerWidth <= 320');
    await expand();
    const card = i => `${dialog}.querySelectorAll('.usage-model')[${i}]`;
    const prices = (i, values) => js(`{ const inputs=${card(i)}.querySelectorAll('input');
      ${JSON.stringify(values)}.forEach((v,n)=>inputs[n].value=v); inputs[0].dispatchEvent(new Event('input',{bubbles:true})); }`);
    assert.match(await js(`${card(0)}.innerText`), /缓存命中率: 40%[\s\S]*USD）: 未知/);
    assert.match(await js(`${card(2)}.innerText`), /订阅.*未获取/);
    assert.equal(await js(`${card(2)}.querySelectorAll('input').length`), 0);
    assert.match(await js(`${card(4)}.innerText`), /输出中含思考 381[\s\S]*写入缓存 5[\s\S]*订阅.*未获取/);
    assert.equal(await js(`${card(4)}.querySelectorAll('input').length`), 0);
    assert.equal(await js(`${card(0)}.querySelector('.usage-settings').open`), false);
    await js(`${card(0)}.querySelector('summary').click()`);
    assert.ok(await fits());
    await prices(0,[2,0.5]);
    assert.match(await js(`${card(0)}.innerText`), /USD）: 未知/);
    await prices(0,[2,0.5,6]);
    assert.ok(await js(`${card(0)}.innerText.includes('$0.0002')`));
    await prices(1,[0,0,0]);
    assert.match(await js(`${card(1)}.innerText`), /缓存命中率: 至少 30%[\s\S]*USD）: 未知/);
    assert.equal(await js('balanceCalls'), 0);
    // Simulate an existing composer fetching quota, never a real account request.
    await js(`(async()=>{
      const host=document.createElement('div'), picker=document.createElement('div'), modelEl=document.createElement('span');
      picker.className='model-picker'; picker.append(modelEl); host.append(picker); document.body.append(host);
      (await import('/js/extensions/codex-quota.js')).syncQuota({modelEl,agentInfo:{provider:'codex'}});
    })()`);
    await wait(`${card(2)}.innerText.includes('5h 73% · 7d 42%')`);
    for (const lang of ['zh','en']) {
      await js(`language('${lang}')`);
      assert.ok(await fits());
      await expand();
      assert.ok(await js(`${card(0)}.innerText.includes('$0.0002')`));
      assert.ok(await js(`${card(2)}.innerText.includes('5h 73% · 7d 42%')`));
      assert.equal(await js('balanceCalls'), 1);
      if (lang === 'en') assert.match(await js(`${card(0)}.innerText`), /Cache hit rate: 40%/);
      await js(`(()=>{
        const card=${card(0)}, inputs=card.querySelectorAll('input');
        card.querySelector('.usage-settings').open=true;
        const original=Storage.prototype.setItem;
        try {
          Storage.prototype.setItem=()=>{throw new DOMException('Full','QuotaExceededError')};
          inputs[0].value='0';
          inputs[0].dispatchEvent(new Event('input',{bubbles:true}));
        } finally { Storage.prototype.setItem=original; }
      })()`);
      const unsaved = lang === 'zh' ? /单价未保存/ : /Rates not saved/;
      assert.match(await js(`${card(0)}.innerText`), unsaved);
      assert.deepEqual(await js(`[...${card(0)}.querySelectorAll('input')].map(i=>i.value)`), ['0','0.5','6']);
      assert.ok(await js(`${card(0)}.innerText.includes('$0.00008')`));
      await prices(0,[2]);
      assert.doesNotMatch(await js(`${card(0)}.innerText`), unsaved);
      assert.ok(await js(`${card(0)}.innerText.includes('$0.0002')`));
      const prefix = lang === 'zh' ? '至少 ' : 'At least ';
      const cacheCells = selector => js(`[...${dialog}.querySelectorAll('${selector} .usage-row')].map(r=>r.lastChild.lastChild.textContent)`);
      assert.deepEqual(await cacheCells('.usage-members'), [prefix+'44','2']);
      assert.ok(await js(`${dialog}.querySelector('.usage-legend .usage-subagent').title.endsWith('${prefix}6')`));
      assert.ok(await js(`${card(1)}.innerText.includes('${prefix}30%')`));
      assert.ok(await js(`${dialog}.querySelector('.usage-metrics > :last-child').title.includes('${prefix}46')`));
      assert.ok(await js(`[${dialog}, ...${dialog}.querySelectorAll('.usage-body,.usage-section,.usage-row,.usage-model,.usage-prices,details,summary')].every(el=>el.scrollWidth<=el.clientWidth+1)`));
    }
    const calls = () => js('[requests.length, balanceCalls]');
    const beforeRename = await calls();
    const labels = `[...${dialog}.querySelectorAll('.usage-member strong')].map(e=>e.firstChild.textContent)`;
    const original = await js(labels);
    assert.equal(original.filter(label=>label.includes(one)).length, 1);
    await js(`(async()=>{
      const { allSessions, setSessions } = await import('/js/store.js');
      setSessions(allSessions.peek().map(s=>s.instanceId==='${one}' ? {...s,title:'改名成员'} : s));
    })()`);
    await wait(`${labels}.includes('改名成员 · ${one}')`);
    assert.deepEqual(await js(labels), original.map(label=>label.includes(one) ? `改名成员 · ${one}` : label));
    assert.deepEqual(await calls(), beforeRename);
    await close();
    await js(`fixture.models[1].cachedMin=0;
      fixture.members[0].subagent.cachedMin=16;
      fixture.members[1].subagent.cached=0`);
    await open(a);
    await expand();
    await wait(`${dialog}?.querySelector('.usage-model')?.innerText.includes('$0.0002')`);
    assert.match(await js(`${card(1)}.innerText`), /Partial \(known: 0\)[\s\S]*Estimated cost \(USD\): Unknown/);
    assert.match(await js(`${dialog}.querySelector('.usage-legend .usage-subagent').title`), /Partial \(known: 0\)/);
    assert.ok(await js(`${card(2)}.innerText.includes('5h 73% · 7d 42%')`));
    assert.equal(await js('balanceCalls'), 1);
    await prices(0,[0,0,0]);
    assert.ok(await js(`${card(0)}.innerText.includes('$0.00')`));
    await close();
    await js(`{
      const zero = {input:0, output:0, cached:0};
      fixture.members = fixture.members.map(m=>({...m, main:zero, subagent:null, workflow:null, partial:false}));
      fixture.models = Array.from({length:8}, (_,i)=>({...zero, provider:'api', model:'model-'+i+'x'.repeat(96)}));
    }`);
    await open(a);
    for (const lang of ['zh','en']) {
      await js(`language('${lang}')`);
      await expand();
      assert.deepEqual(await js(`[...${dialog}.querySelectorAll('.usage-legend b')].map(e=>e.textContent)`), ['—']);
      assert.equal(await js(`${dialog}.querySelectorAll('.usage-model,input').length`), 0);
      assert.equal(await js(`${dialog}.querySelectorAll('.usage-item').length`), 8);
      assert.ok(await fits());
      await js(`${dialog}.querySelector('.usage-models summary').click()`);
      await wait(`${dialog}.querySelectorAll('.usage-model').length===1`);
      assert.doesNotMatch(await js(`${dialog}.querySelector('.usage-model').innerText`), /model-0/);
      assert.ok(await fits());
    }
    await close();
    await js('window.hold=true'); await open(a); await wait('!!window.releaseUsage');
    await close(); await js('window.hold=false'); await open(b);
    await wait(`${dialog}?.innerText.includes('No records')`);
    assert.equal(await js(`${dialog}.querySelectorAll('details,.usage-legend,.usage-source-bar,.usage-metrics').length`), 0);
    await js('releaseUsage()'); await delay(100);
    assert.doesNotMatch(await js(`${dialog}.innerText`), /165|统计项目/);
    await close();
    for (const flag of ['wrong','fail']) {
      await js(`window.${flag}=true`); await open(b);
      await wait(`${dialog}?.innerText.includes('Could not load usage')`);
      await close(); await js(`window.${flag}=false`);
    }
    assert.equal(unexpected, 0);
    assert.equal(await js('requests.length'), 8);
    console.log('PASS project usage: lazy GET, totals, categories, model rates, cached quota, partial/unknown, 320px zh/en, stale and mismatched responses, empty/error');
  } finally { win.destroy(); await f.hub.shutdown(); clearTimeout(timeout); }
}).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
