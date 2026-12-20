const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setup, delay } = require('./project-continuation-fixture.cjs');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-project-graph-'));
app.setPath('userData', userData);
app.once('quit', () => fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 }));
app.on('window-all-closed', () => {});
const timeout = setTimeout(() => app.exit(1), 45000);
app.whenReady().then(async () => {
  const f = await setup();
  const win = new BrowserWindow({ show: false, width: 1000, height: 760,
    webPreferences: { partition: 'graph-test', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  try {
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => done({ cancel: new URL(url).origin !== f.base }));
    const cwd = f.e.dir;
    const chat = async () => (await f.api('/sessions', { cwd, kind: 'agent' })).value.instanceId;
    const one = await chat(), two = await chat();
    const projectId = (await f.api('/api/projects', { action: 'create', name: 'Graph', cwd, add: [one, two] })).value.find(p => p.name === 'Graph').id;
    const step = (id, state, dependsOn, taskIds = []) => ({ id, state, member: one, dependsOn, attempts: taskIds.length, taskIds });
    const plan = { work: 'build', owner: two, round: 2, maxRounds: 3, steps: [
      step('merge', 'review', ['a', 'b', 'root']), step('a', 'revise', ['root'], ['a1', 'a2']),
      step('b', 'running', ['root'], ['b1']), step('root', 'accepted', [], ['r1', 'missing'])
    ] };
    const graph = { projectId, partial: true, plans: [plan, { ...plan, steps: [step('loop', 'blocked', ['loop'])] }] };
    const usage = { projectId, tasks: ['a1','a2','b1','r1'].map(taskId => ({ taskId, memberId: taskId === 'b1' ? two : one, input: 21, output: 5, cached: 10 })) };
    const js = code => win.webContents.executeJavaScript(code);
    async function wait(code) {
      for (let i = 0; i < 220; i++) { if (await js(code)) return; await delay(40); }
      throw Error('Timeout: ' + code + ' ' + await js('document.querySelector("dialog[open]")?.innerText'));
    }
    await win.loadURL(f.base);
    await js(`(async () => {
      window.language = (await import('/js/i18n.js')).setLang;
      language('zh');
      window.calls = []; window.graphData = ${JSON.stringify(graph)}; window.usageData = ${JSON.stringify(usage)};
      const real = window.fetch;
      window.fetch = async (url, init) => {
        if (!String(url).startsWith('/api/projects/${projectId}/')) return real(url, init);
        const resource = String(url).split('/').pop();
        calls.push([resource, init?.method || 'GET']);
        if (calls.length === 1 && resource === 'graph') {
          await new Promise(resolve => window.releaseGraph = resolve);
          return new Response('', { status: 503 });
        }
        if (window.holdGraph && resource === 'graph') await new Promise(resolve => window.resumePoll = resolve);
        if (window.holdUsage && resource === 'usage') await new Promise(resolve => window.releaseUsage = resolve);
        if (window.fail === resource) return new Response('', { status: window.failStatus || 503 });
        return Response.json(resource === 'graph' ? graphData : usageData);
      };
      window.projects = await import('/js/projects.js'); projects.showProjects(true);
      window.dlg = () => document.querySelector('.project-graph-dialog[open]');
      window.refreshGraph = () => dlg().querySelector('.project-button').click();
    })()`);
    const group = `document.querySelector('[data-project-group="${projectId}"]')`;
    await wait(`!!${group}?.querySelector('.project-graph')`);
    await js(`{const group=${group}, toggle=group.querySelector('.project-toggle');
      if(toggle.getAttribute('aria-expanded')==='false') toggle.click();
      group.querySelector('.project-heading .project-more').click()}`);
    await wait(`${group}.querySelector('.project-graph').offsetWidth>0`);
    assert.deepEqual(await js('calls'), []);
    await js(`${group}.querySelector('.project-graph').click()`);
    await wait(`dlg()?.innerText.includes('加载中') && typeof releaseGraph === 'function'`);
    await delay(50);
    assert.equal(await js(`dlg().querySelector('.project-button').disabled`), true);
    await js('refreshGraph()');
    assert.equal(await js('calls.length'), 2);
    await js('releaseGraph()');
    const failed = await js(`dlg().querySelector('.graph-body').innerText`);
    assert.ok(failed.includes('工作流图暂不可用'), failed);
    await js('refreshGraph()');
    await wait(`dlg()?.querySelectorAll('path').length===5 && dlg().innerText.includes('Token: 52')`);
    assert.deepEqual(await js('calls.slice(0,2)'), [['graph','GET'],['usage','GET']]);
    assert.deepEqual(await js(`[...dlg().querySelectorAll('.graph-level')].map(l=>l.childElementCount)`), [1,2,1]);
    assert.equal(await js(`dlg().querySelectorAll('path.critical').length`), 2);
    const text = await js('dlg().innerText');
    for (const s of ['完成待验收','返工','轮次 2 / 3','数据不完整','工作流图暂不可用','空闲']) assert.ok(text.includes(s), text);
    assert.equal(text.match(/Token: 未知/g)?.length, 3);
    await js(`graphData.plans[0].steps[0].state='blocked'`);
    await wait(`dlg().innerText.includes('阻塞')`);
    assert.equal(await js(`calls.filter(([r])=>r==='usage').length`), 2);
    await js(`Object.assign(graphData.plans[0].steps[0],{state:'unavailable',member:null});
      usageData.members = [{id:'${one}', partial:true}, {id:'${two}', partial:false}];
      graphData.plans[0].steps[2].member = '${two}'; refreshGraph()`);
    await wait(`!dlg().querySelector('.project-button').disabled && dlg().innerText.includes('Token: 26')`);
    assert.equal(await js(`dlg().innerText.match(/Token: 未知/g)?.length`), 3);
    await js(`usageData.members.push({id:'${one}',partial:false}); refreshGraph()`);
    await wait(`!dlg().querySelector('.project-button').disabled`);
    assert.equal(await js(`dlg().innerText.match(/Token: 未知/g)?.length`), 3);
    await js(`usageData.members.pop(); usageData.members.shift(); refreshGraph()`);
    await wait(`!dlg().querySelector('.project-button').disabled && dlg().innerText.includes('Token: 26')`);
    assert.equal(await js(`dlg().innerText.match(/Token: 未知/g)?.length`), 3);
    await js(`usageData.members.unshift({id:'${one}',partial:false}); refreshGraph()`);
    await wait(`!dlg().querySelector('.project-button').disabled && dlg().innerText.includes('Token: 52')`);
    win.setContentSize(320, 580);
    await wait('innerWidth<=320');
    for (const theme of ['light', 'dark']) for (const lang of ['zh', 'en']) {
      await js(`document.documentElement.dataset.theme='${theme}'; language('${lang}')`);
      await wait(`dlg().querySelector('path.critical')?.getTotalLength()>40`);
      assert.ok(await js(`dlg().querySelector('[data-state="unavailable"]')?.innerText.includes('${lang==='zh'?'已停用':'Unavailable'}')`));
      assert.equal(await js(`dlg().querySelector('[data-state="unavailable"] .graph-step-head + div').textContent`), lang==='zh'?'未知':'Unknown');
      assert.ok(await js(`[dlg(),dlg().querySelector('.graph-body'),...dlg().querySelectorAll('.graph-step')].every(n=>n.scrollWidth<=n.clientWidth+1)`));
      assert.ok(await js(`getComputedStyle(dlg().querySelector('path.critical')).stroke !== 'none'`));
    }
    await js(`Object.assign(graphData.plans[0].steps[0],{state:'blocked',member:'${one}'});
      window.scrolls = () => [...dlg().querySelectorAll('.graph-scroll')];
      graphData.plans.push({...graphData.plans[0], owner:'${one}'}, {...graphData.plans[0], work:'other'}); refreshGraph()`);
    await wait(`scrolls().length===3 && !dlg().querySelector('.project-button').disabled`);
    assert.deepEqual(await js(`scrolls().map((s,i)=>{ s.scrollLeft=i*20; return s.scrollLeft })`), [0,20,40]);
    await js(`graphData.plans.reverse(); refreshGraph()`);
    await wait(`dlg().querySelector('h3').textContent.startsWith('other') && !dlg().querySelector('.project-button').disabled`);
    assert.deepEqual(await js(`scrolls().map(s=>s.scrollLeft)`), [40,20,0]);
    // Let consecutive automatic polls fail and recover without a manual refresh.
    assert.equal(await js(`window.fail='graph'; const bodyScroll=dlg().querySelector('.graph-body');
      bodyScroll.scrollTop=80; bodyScroll.scrollTop`), 80);
    await wait(`!dlg().querySelector('.graph-step') && dlg().innerText.includes('Workflow graph unavailable')`);
    await js(`window.fail=null`);
    await wait(`scrolls().length===3 && !dlg().querySelector('.project-button').disabled`);
    assert.equal(await js(`dlg().querySelector('.graph-body').scrollTop`), 80);
    assert.deepEqual(await js(`scrolls().map(s=>s.scrollLeft)`), [40,20,0]);
    await js(`graphData.plans.reverse().splice(2);
      graphData.plans.push({work:'retained', owner:'${one}', steps:[{...graphData.plans[0].steps[2], dependsOn:[]}]}); refreshGraph()`);
    await wait(`dlg().innerText.includes('retained') && !dlg().querySelector('.project-button').disabled`);
    assert.equal(await js(`dlg().querySelector('.graph-plan:last-child article').title`), two);
    await js(`Object.assign(graphData.plans.at(-1),{round:2,maxRounds:5,phase:'completed',timeline:[{round:1,outcome:'progress',reason:'First correction'},{round:2,outcome:'met',reason:'Review passed'}]});
      graphData.plans.at(-1).steps[0].title='Platform checks'; refreshGraph()`);
    await wait(`dlg().querySelector('.graph-single')?.innerText.includes('Platform checks') && !dlg().querySelector('.project-button').disabled`);
    assert.equal(await js(`dlg().querySelector('.graph-plan:last-child .graph-board')`),null);
    await js(`dlg().querySelector('.graph-history summary').click();
      graphData.plans.at(-1).timeline.push({round:3,outcome:'met',reason:'Latest verdict'});
      graphData.plans.at(-1).round=3; refreshGraph()`);
    await wait(`dlg().querySelectorAll('.graph-track button').length===3 && !dlg().querySelector('.project-button').disabled`);
    assert.ok(await js(`dlg().innerText.includes('Latest verdict')`),'default follows latest settled round');
    await js(`dlg().querySelector('.graph-track button').click()`);
    assert.ok(await js(`dlg().innerText.includes('First correction')`));
    await js(`graphData.plans.at(-1).timeline.push({round:4,outcome:'met',reason:'Fourth verdict'});
      graphData.plans.at(-1).round=4; refreshGraph()`);
    await wait(`dlg().querySelectorAll('.graph-track button').length===4 && !dlg().querySelector('.project-button').disabled`);
    assert.ok(await js(`dlg().innerText.includes('First correction')`),'preserve explicit historical selection');
    await js('window.holdGraph=true');
    await wait(`typeof resumePoll==='function'`);
    await f.api('/api/projects', { action: 'members', id: projectId, remove: [two] });
    await js(`projects.loadSidebarProjects().then(()=>true)`);
    const redacted = `dlg().querySelectorAll('.graph-plan').length===1 && dlg().innerText.includes('retained') &&
      !dlg().innerHTML.includes('${two}') && dlg().querySelector('article').title==='Unknown' &&
      dlg().querySelector('article').dataset.state==='unknown' &&
      dlg().querySelector('.graph-step-head + div').textContent==='Unknown' && dlg().innerText.includes('Token: Unknown')`;
    await wait(redacted);
    await js('window.holdGraph=false; resumePoll()');
    await wait(`!dlg().querySelector('.project-button').disabled`);
    assert.ok(await js(redacted));
    await f.api('/api/projects', { action: 'members', id: projectId, add: [two] });
    await js(`graphData.plans.pop(); projects.loadSidebarProjects().then(()=>true)`);
    await wait(`dlg().innerText.includes('Blocked')`);
    await js(`window.holdUsage=true; refreshGraph()`);
    await wait(`typeof releaseUsage==='function'`);
    const count = await js('calls.length');
    await wait(`calls.length > ${count}`);
    assert.equal(await js(`calls.at(-1)[0]`),'graph');
    await js('window.holdUsage=false;releaseUsage()');
    await wait(`!dlg().querySelector('.project-button').disabled`);
    await js(`window.fail='usage'; refreshGraph()`);
    await wait(`dlg().innerText.includes('Could not load usage') && dlg().innerText.includes('Blocked')`);
    assert.equal(await js(`dlg().innerText.match(/Token: Unknown/g).length`), 4);
    assert.ok(await js(`[dlg(),dlg().querySelector('.graph-body')].every(n=>n.scrollWidth<=n.clientWidth+1)`));
    await js(`window.fail='graph'; refreshGraph()`);
    await wait(`!dlg().querySelector('.graph-step') && dlg().innerText.includes('Workflow graph unavailable')`);
    await js(`window.failStatus=403; refreshGraph()`);
    await wait(`dlg().innerText.includes('only available locally') && !dlg().querySelector('.project-button').disabled`);
    const denied = await js('calls.length');
    const poll = 'projects.showProjects(false); projects.showProjects(true)';
    await js(`language('zh'); ${poll}`);
    assert.ok(await js(`dlg().innerText.includes('仅本机可用')`));
    assert.equal(await js('calls.length'), denied);
    await js(`language('en'); window.fail=null; graphData.plans=[]; refreshGraph()`);
    await wait(`dlg().innerText.includes('No workflow steps')`);
    const recovered = await js('calls.length');
    await js(poll);
    assert.equal(await js('calls.length'), recovered + 1);
    // Swapping A→X, B→Y must change the visible segments, not just their grouping into paths.
    const pairing = async (x, y) => {
      const steps = [step('A','ready',[]), step('B','ready',[]), step('C','ready',[]),
        step('mid','waiting',['C']), step('X','waiting',['mid',x]), step('Y','waiting',['mid',y])];
      await js(`graphData.plans=[{work:'pairs-${x}',owner:'${two}',steps:${JSON.stringify(steps)}}]; refreshGraph()`);
      await wait(`dlg().innerText.includes('pairs-${x}') && dlg().querySelectorAll('path').length===5 && !dlg().querySelector('.project-button').disabled`);
      const routes = await js(`[...dlg().querySelectorAll('path')].map(p=>p.getAttribute('d')).filter(d=>d.includes(' H'))`);
      assert.equal(routes.length, 2);
      const segments = routes.flatMap(d => {
        const [a, top, out, lane, into, b, bottom] = d.match(/[\d.]+/g).map(Number);
        return [[a,top,a,out], [a,out,lane,out], [lane,out,lane,into], [lane,into,b,into], [b,into,b,bottom]];
      });
      // Compare the gutter X and both turn heights of the two vertical runs.
      const first = segments[2], second = segments[7];
      for (const i of [0, 1, 3]) assert.ok(Math.abs(first[i] - second[i]) >= 4);
      return segments.sort();
    };
    assert.notDeepEqual(await pairing('A','B'), await pairing('B','A'));
    await js(`dlg().close()`);
    const before = await js('calls.length');
    await delay(5300);
    assert.equal(await js('calls.length'), before);
    console.log('PASS Electron project graph: lazy GET, DAG, cycle isolation, review, retry totals, polling, narrow en/zh, errors and empty');
  } finally { win.destroy(); await f.hub.shutdown(); clearTimeout(timeout); }
}).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
