// Run with electron tests/atlas-render.cjs after build. No user profile or provider required.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'alpha-atlas-'));
process.env.HOME=process.env.AGENT_SH_HOME=home;
app.setPath('userData',home);
for(const key of Object.keys(process.env)) if (/API_KEY|AUTH_TOKEN|ACCESS_TOKEN|ASHUB_TOKEN/.test(key)) delete process.env[key];
app.on('window-all-closed',()=>{});
if(process.env.ATLAS_PREVIEW) fs.mkdirSync(process.env.ATLAS_PREVIEW,{recursive:true});
app.whenReady().then(async()=>{
  const {startHub}=await import('../dist/hub.js');
  const hub=startHub({host:'127.0.0.1',port:0,webRoot:path.resolve(__dirname,'../web')});
  if(!hub.server.listening) await require('node:events').once(hub.server,'listening');
  const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
  const wc=win.webContents, run=s=>wc.executeJavaScript(s);
  const errors=[];
  wc.on('console-message',d=>{if(d.level==='error')errors.push(d.message.slice(0,120))});
  try {
    await win.loadURL(`http://127.0.0.1:${hub.server.address().port}`);
    await run('document.fonts.ready.then(()=>true)');
    await new Promise(r=>setTimeout(r,700));
    for(const [theme,w,h] of [['light',1280,800],['dark',960,660],['light',680,510]]){
      win.setContentSize(w,h);
      await run(`document.documentElement.dataset.theme='${theme}'`);
      await new Promise(r=>setTimeout(r,350));
      const info=await run(`({width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth,css:[...document.styleSheets].filter(s=>s.href?.includes('/atlas')&&s.cssRules.length).length, welcome:document.querySelector('.welcome-title').innerText})`);
      console.log(info);
      if(w<=700) assert.equal(await run(`document.querySelector('.app').classList.contains('sidebar-collapsed')`),true);
      assert.equal(await run(`document.querySelector('.welcome-save').getBoundingClientRect().bottom <= innerHeight`),true);
      if(process.env.ATLAS_PREVIEW) fs.writeFileSync(path.join(process.env.ATLAS_PREVIEW,`atlas-${w}.png`),(await wc.capturePage()).resize({width:Math.min(w,900)}).toPNG());
      assert.equal(info.css,3); assert.equal(info.overflow,0); assert.ok(info.welcome);
    }
    win.setContentSize(1100,760);
    assert.deepEqual(await run(`(()=>{const root=document.documentElement;root.dataset.theme='light';return ['dark','blue','light','dark','blue'].map(()=>{document.querySelector('#theme-toggle').click();return localStorage.getItem('ash-theme')})})()`),['dark','blue','light','dark','blue']);
    await new Promise((resolve,reject)=>{wc.once('did-finish-load',resolve);wc.reload()});
    assert.deepEqual(await run(`[document.documentElement.dataset.theme,getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()]`),['blue','#2e4fc0']);
    await run(`document.querySelector('#config-toggle').click()`);
    await new Promise(r=>setTimeout(r,450));
    assert.ok(await run(`document.querySelector('#config-overlay').getBoundingClientRect().width>0`));
    await run(`document.querySelector('#config-close').click()`);
    const disclosure=await run(`(async()=>{
      const activity=await import('/js/stream/activity.js');
      const target=document.createElement('div'), node=document.createElement('div'), session={};
      target.className='live-wrap'; document.body.append(target);
      node.className='thinking-block collapsed'; node.textContent='检查排版';
      activity.resetActivity(session);
      const box=activity.prepareActivityNode(session,node,target); target.append(box);
      const head=box.querySelector('.execution-activity-head');
      const states=[head.getAttribute('aria-expanded')];
      for(let i=0;i<2;i++){head.click();states.push(head.getAttribute('aria-expanded'));}
      activity.disposeActivity(session); target.remove();return states;
    })()`);
    assert.deepEqual(disclosure,['false','true','false']);
    // Populate the actual sidebar shell with isolated Chinese sample rows.
    win.setContentSize(1100,760);
    await new Promise(r=>setTimeout(r,350));
    await run(`(()=>{
      const q=s=>document.querySelector(s);
      q('#ordinary-label').textContent='会话'; q('.projects-head > span').textContent='项目';
      q('#ordinary-count').textContent='1';
      const entries=q('.conversation-entries');
      if(entries){entries.hidden=false; entries.innerHTML='<div class="conversation-entry"><button class="conversation-entry-open">✧　个人助手</button><button>⋯</button></div>'}
      q('#sessions').hidden=false;
      q('#sessions').innerHTML='<li class="session-group-head">今天<span class="bucket-count">1</span></li><li><a><span class="session-title">A Simple Greeting</span><span class="session-meta"><span class="session-cwd">alpha</span><span class="session-time">46m</span></span></a></li>';
      const chat=(name,state='')=>'<div class="project-chat-row"><a href="#" class="project-chat '+state+'"><span class="project-chat-dot"></span><span class="project-chat-name">'+name+'</span></a><button class="project-more">⋯</button></div>';
      q('#projects').innerHTML='<div class="project-group"><div class="project-heading"><button class="project-toggle" aria-expanded="true"><span class="project-caret">⌄</span><span class="project-name">alpha 项目维护</span><span class="project-count">3</span></button><button class="project-more">⋯</button></div><div class="project-details"><div class="project-directory">alpha · main</div>'+chat('调度对话','current')+'<button class="project-other-toggle"><span class="project-other-head"><span class="project-other-label">其他对话</span><span class="project-other-count">2</span></span></button>'+chat('消息与输入体验')+chat('工作台导航设计')+'</div></div>';
    })()`);
    for(const theme of ['light','dark']) {
      await run(`document.documentElement.dataset.theme='${theme}'`);
      await new Promise(r=>setTimeout(r,250));
      const metrics=await run(`['#ordinary-label','.projects-head > span','#sessions .session-title','.project-chat-name'].map(s=>{const e=document.querySelector(s), c=getComputedStyle(e);const r=document.createRange();r.selectNodeContents(e);return [c.fontSize,c.fontWeight,Math.round(r.getBoundingClientRect().left)]})`);
      const shadows=await run(`(()=>{const link=document.querySelector('#sessions li > a'),row=link.parentElement;row.classList.add('current');const values=[row,link,document.querySelector('.project-chat.current')].map(el=>getComputedStyle(el).boxShadow);row.classList.remove('current');return values;})()`);
      assert.match(shadows[0],/inset/);
      assert.equal(shadows[1],'none');
      assert.equal(shadows[2],shadows[0],'selected project and standalone rows share one elevation');
      console.log(theme,metrics);
      assert.deepEqual(metrics[0],metrics[1]); assert.equal(metrics[2][0],metrics[3][0]); assert.equal(metrics[3][2]-metrics[2][2],15,'selected project chat retains its nested indent');
      if(process.env.ATLAS_PREVIEW) fs.writeFileSync(path.join(process.env.ATLAS_PREVIEW,`sidebar-${theme}.png`),(await wc.capturePage({x:0,y:0,width:260,height:530})).resize({width:325}).toPNG());
    }
    // Exercise typography without touching real conversations or calling a model.
    await run(`document.body.innerHTML = '<div style="display:flex;height:100vh;background:var(--bg)"><div class="sidebar" style="position:static;width:250px;flex:none"><ul class="session-list"></ul></div><div class="live-wrap" style="min-width:0;padding:24px;flex:1"><article class="agent-reply"><h1>项目进度与交付</h1><p>本周整理了 alpha 的 UI 细节，重点检查 <code>session-title</code> 与时间排版。</p><h2>验收结果</h2><ul><li>中英文混排，标点与数字 1280px</li><li>检查长标题和时间戳</li></ul><blockquote>所有内容均为测试样例。</blockquote><table><thead><tr><th>检查项</th><th>尺寸</th></tr></thead><tbody><tr><td>主窗口</td><td>1280</td></tr><tr><td>窄窗口</td><td>680</td></tr></tbody></table><pre><code>const theme = "atlas";</code></pre></article></div></div>';
      document.querySelector('.session-list').innerHTML=['工作台设计与验收','分析长标题下的 Markdown 表格和代码换行情况','API 接口文档'].map((t,i)=>'<li class="'+(i?'':'current')+'"><a href="#"><span class="session-title">'+t+'</span><span class="session-meta"><span class="session-cwd">~/Desktop/alpha</span><span class="session-time">10:2'+i+'</span></span></a></li>').join(''); true`);
    for (const [width, theme] of [[960,'dark'],[760,'light']]) {
      win.setContentSize(width,600);
      await run(`document.documentElement.dataset.theme='${theme}'`);
      await new Promise(r=>setTimeout(r,200));
      if(process.env.ATLAS_PREVIEW) fs.writeFileSync(path.join(process.env.ATLAS_PREVIEW,`type-${theme}.png`),(await wc.capturePage()).toPNG());
      const checks=await run(`(()=>{const el=s=>document.querySelector(s), css=s=>getComputedStyle(el(s));return {
        clipped:el('li:nth-child(2) .session-title').scrollWidth>el('li:nth-child(2) .session-title').clientWidth,
        time:el('.session-time').getBoundingClientRect().right<=el('.sidebar').getBoundingClientRect().right,
        hierarchy:parseFloat(css('h1').fontSize)>parseFloat(css('h2').fontSize),
        row:css('td').verticalAlign==='top', code:css('pre code').fontVariantLigatures==='none' && css('pre code').fontFeatureSettings.includes('"liga" 0'),
        overflow:el('article').scrollWidth<=el('article').clientWidth};})()`);
      console.log(theme,checks); assert.ok(Object.values(checks).every(Boolean));
    }
    for (const [width,theme] of [[390,'light'],[1080,'dark']]) {
      win.setContentSize(width,600);
      await run(`(async()=>{
        document.documentElement.dataset.theme='${theme}';
        const wrap=document.createElement('div'); wrap.id='plan-test'; wrap.className='live-wrap chat-wrap';
        wrap.dataset.uiConversationCenter='true'; wrap.style.cssText='position:fixed;inset:0;z-index:99999;background:var(--bg);visibility:visible!important;opacity:1!important;display:flex!important;pointer-events:auto!important;width:100vw;height:100vh';
        wrap.innerHTML='<div class="chat-body session-stream" style="height:100%"><div style="height:300px"></div></div>';
        document.body.replaceChildren(wrap);
        const streamEl=wrap.firstChild,session={streamEl,state:{},scroll:{stickToBottom:false}},todo=await import('/js/stream/todo-block.js');
        const block=todo.createTodoBlock(session);
        todo.updateTodoBlock(session,[{title:'核对页面布局',status:'done'},{title:'优化任务列表与对话间距',status:'in_progress'},{title:'验证深浅主题',status:'pending'}]);
        // High contrast all the way to the gutters; verify it is visible below the rail only.
        const marker=document.createElement('div');
        marker.style.cssText='height:1800px;background:magenta;box-shadow:0 0 0 100vw magenta;clip-path:inset(0 -100vw)';
        streamEl.append(marker);streamEl.scrollTop=650;
        wrap.finish=()=>todo.settleTodoBlock(session);
      })()`);
      for (const expanded of [true,false]) {
        await new Promise(r=>setTimeout(r,400));
        const size=await run(`(()=>{const b=document.querySelector('#plan-test .todo-block'),r=b.getBoundingClientRect();return [r.y,r.height,b.parentNode.scrollWidth-b.parentNode.clientWidth,b.querySelector('button').getAttribute('aria-expanded')]})()`);
        const below=(await wc.capturePage({x:width/2,y:Math.ceil(size[1])+20,width:5,height:5})).toBitmap();
        // Allow for monitor color profiles when detecting saturated magenta.
        const markerAt=(p,i)=>p[i]>190 && p[i+1]<95 && p[i+2]>190;
        assert.ok(markerAt(below,0),'marker must be visible below the rail');
        assert.deepEqual([size[0],size[2],size[3]],[0,0,String(expanded)]);
        const shot=await wc.capturePage({x:0,y:0,width,height:Math.floor(size[1])});
        const pixels=shot.toBitmap();
        for(let i=0;i<pixels.length;i+=4) if(markerAt(pixels,i)) assert.fail('conversation visible behind plan');
        if(process.env.ATLAS_PREVIEW) fs.writeFileSync(path.join(process.env.ATLAS_PREVIEW,`plan-${theme}-${expanded}.png`),shot.toPNG());
        if(expanded) await run(`document.querySelector('#plan-test .todo-head').click()`);
      }
      assert.ok(await run(`(()=>{const wrap=document.querySelector('#plan-test');wrap.finish();const top=wrap.querySelector('.todo-block').getBoundingClientRect().top;wrap.remove();return top<0})()`));
    }
    assert.deepEqual(errors,[]);
  } catch (error) { console.error(error); process.exitCode=1; throw error; }
  finally { win.destroy(); await hub.shutdown(); }
}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
app.on('quit',()=>fs.rmSync(home,{recursive:true,force:true}));
