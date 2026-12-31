// Actual desktop resource UI and host confirmation protocol, using only loopback fixtures.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), os = require('node:os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-resource-ui-'));
app.setPath('userData', path.join(dir, 'profile'));
app.setPath('sessionData', path.join(dir, 'profile'));
app.on('window-all-closed', () => {});
const timeout = setTimeout(() => app.exit(1), 25000);
const web = path.resolve(__dirname, '../web');
app.whenReady().then(async () => {
  let win, server;
  const controller = new AbortController();
  try {
    const { PluginInteractions } = await import('../dist/extensions/interactions.js');
    const interactions = new PluginInteractions({},()=>{},controller.signal);
    let confirmed = 0;
    const rows = [];
    const reviewRow = (title,label) => ({title,actions:[{id:'review',label,values:{title}}]});
    const view = () => ({actions:[],rows:[...(confirmed ? [] : [reviewRow('Fixture item','Review item')]),...rows],note:`Confirmed: ${confirmed}`});
    interactions.bind('fixture',controller.signal).register('review',{
      view,
      prepare: (action,values) => {
        assert.equal(action,'review');
        return {
          preview:{title:'Confirm item',fields:[{label:'Item',value:values.title}]},
          execute:()=>{confirmed++;return view();},
        };
      },
    });
    const requests = [];
    server = http.createServer(async (req,res)=>{
      const pathname=new URL(req.url,'http://fixture.local').pathname;
      try {
        if (await interactions.handle(req,res,async req=>{
          let raw=''; for await(const chunk of req) raw+=chunk;
          requests.push(JSON.parse(raw)); return raw;
        })) return;
        const file=path.resolve(web,'.'+(pathname==='/'?'/index.html':pathname));
        if (!file.startsWith(web+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return res.writeHead(404).end();
        const type=path.extname(file), contents=fs.readFileSync(file);
        res.setHeader('Content-Type',type==='.js'?'text/javascript':type==='.css'?'text/css':'text/html');
        res.end(type==='.html'?contents.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,''):contents);
      } catch(e){res.writeHead(500).end(String(e));}
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    win=new BrowserWindow({show:false,width:1180,height:900,webPreferences:{backgroundThrottling:false}});
    await win.loadURL('http://127.0.0.1:'+server.address().port);
    const evaluate=code=>win.webContents.executeJavaScript(code);
    await evaluate(`(async()=>{
      const {mountResource}=await import('/js/extensions/resource-view.js');
      const {lang}=await import('/js/i18n.js');lang.value='en';
      const host=document.createElement('main');host.id='workflow-test';document.body.replaceChildren(host);
      mountResource(host,{pluginId:'fixture'},'review');
      window.workflowButton=label=>[...host.querySelectorAll('button')].find(b=>b.textContent===label);
    })()`);
    const wait=async dialog=>{
      for(let i=0;i<240;i++) {if(await evaluate(dialog))return; await new Promise(r=>setTimeout(r,30));}
      throw Error('Waiting for '+dialog);
    };
    const byName=label=>`workflowButton(${JSON.stringify(label)})`;
    // Send trusted keyboard events to this loopback fixture window only.
    win.show();
    win.focus();
    win.webContents.focus();
    await wait('document.hasFocus()');
    win.webContents.debugger.attach('1.3');
    const key=(type,autoRepeat=false)=>win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{
      key:'Enter',code:'Enter',windowsVirtualKeyCode:13,type,autoRepeat,
      text:type==='keyDown'?'\r':'',
    });
    const enter=async()=>{await key('keyDown');await key('keyUp');};
    const focused=label=>evaluate(`document.activeElement===${byName(label)}`);
    await wait('!!'+byName('Review item'));
    await evaluate(`(() => {
      const button=${byName('Review item')};
      for(let parent=button.parentElement;parent;parent=parent.parentElement)
        if(parent.tagName==='DETAILS')parent.open=true;
      button.focus();
    })()`);
    assert.equal(await focused('Review item'),true,'review trigger receives focus');
    await key('keyDown');
    await wait(`document.querySelector('#workflow-test dl')?.textContent.includes('Fixture item')`);
    assert.equal(await evaluate('document.activeElement.matches("#workflow-test h3")'),true,'preview starts at its heading');
    await key('keyDown',true);
    // Even if the user reaches Confirm while Enter is held, repeat isn't consent.
    await evaluate(`(() => {
      const confirm=${byName('Confirm')};
      confirm.focus();
      confirm.addEventListener('keydown',event=>{
        window.confirmRepeat=event.isTrusted && event.repeat && event.defaultPrevented;
      },{once:true});
    })()`);
    await key('keyDown',true);
    await key('keyUp');
    assert.equal(await evaluate('window.confirmRepeat'),true,'trusted repeat on Confirm was suppressed');
    assert.equal(confirmed,0);
    win.setContentSize(390,780);
    assert.equal(await evaluate('document.documentElement.scrollWidth>innerWidth'),false);
    await evaluate(byName('Cancel')+'.focus()');
    await key('keyDown');
    assert.equal(await focused('Review item'),true,'Cancel restores the review trigger');
    await evaluate(`${byName('Review item')}.addEventListener('keydown',event=>{
      window.cancelRepeat=event.isTrusted && event.repeat;
      window.cancelPrevented=event.defaultPrevented;
    },{once:true})`);
    await key('keyDown',true);
    await key('keyUp');
    assert.equal(await evaluate('window.cancelRepeat'),true,'trusted repeat reached the restored trigger');
    await wait(`window.cancelPrevented || !!${byName('Confirm')}`);
    assert.equal(confirmed,0);
    assert.equal(requests.filter(r=>r.confirm).length,0);
    assert.equal(requests.filter(r=>r.action==='review').length,1,'holding Enter on Cancel must not reopen the preview');
    assert.equal(await focused('Review item'),true,'Cancel keeps focus until a fresh press');
    await enter();
    await wait('!!'+byName('Confirm'));
    await evaluate(byName('Confirm')+'.focus()');
    await enter();
    await wait(`document.querySelector('#workflow-test').textContent.includes('Confirmed: 1')`);
    assert.equal(confirmed,1);
    assert.equal(requests.filter(r=>r.confirm).length,1);
    console.log('PASS desktop resource preview focus, Enter repeat protection, cancellation, confirmation, and narrow layout');
    await evaluate(`(async()=>{
      const {mountResource}=await import('/js/extensions/resource-view.js');
      const host=document.createElement('div');host.id='recovery';document.body.append(host);
      const initial={viewKey:'quick-ended-0',actions:[],refresh:false,rows:[{rowId:'one',title:'Synthetic study',
        status:'Superseded',inlineActions:true,actions:[{id:'restore-work',label:'Restore for review…',values:{id:'one',token:'history-token'}}]}]};
      window.restoreCount=0;
      window.closeRecovery=mountResource(host,{pluginId:'fixture'},'restore',{request:body=>{
        if(!body)return {view:initial};
        if(body.action==='restore-work' && body.values.token==='history-token')return {confirmation:{id:'restore',preview:{
          title:'Restore for manual review?',fields:[{label:'Progress',value:'Round 8/50 · 1/3 attempts. Nothing starts.'}]}}};
        if(body.confirm!=='restore') throw Error('Unexpected action');
        window.restoreCount++;
        return {view:{viewKey:'quick-current-0',actions:[],refresh:false,rows:[{rowId:'one',title:'Synthetic study',
          status:'Awaiting manual review',actions:[],disclosure:{label:'Details',detail:'3 inputs · 1/3 attempts · 0 recoveries'}}]}};
      }});
    })()`);
    await wait(`!!document.querySelector('#recovery [data-resource-action="restore-work"]')`);
    await evaluate(`document.querySelector('#recovery [data-resource-action="restore-work"]').click()`);
    await wait(`document.querySelector('#recovery dl')?.textContent.includes('8/50')`);
    assert.equal(await evaluate('window.restoreCount'),0);
    await evaluate(`[...document.querySelectorAll('#recovery button')].find(b=>b.textContent==='Confirm').click()`);
    await wait(`document.querySelector('#recovery').textContent.includes('Awaiting manual review')`);
    assert.equal(await evaluate(`window.restoreCount===1 && document.documentElement.scrollWidth<=innerWidth`),true);
    await evaluate(`window.closeRecovery();document.querySelector('#recovery').remove()`);
    console.log('PASS narrow history recovery preview, confirmation and status transition');

    await evaluate(`(async()=>{
      const {mountResource}=await import('/js/extensions/resource-view.js');
      const pages=document.createElement('div'), other=document.createElement('div');
      pages.id='paging';other.id='other-resource';document.body.append(pages,other);
      const pageAction=(label,page)=>({id:'page',label,values:{page}});
      const view=page=>({actions:[
        ...(page>0?[pageAction('Previous',page-1)]:[]),
        ...(page<2?[pageAction('Next',page+1)]:[]),
      ],rows:[],note:'Page '+(page+1),refresh:false});
      let page=0;
      mountResource(pages,{pluginId:'fixture'},'paging',{request:body=>body
        ? new Promise(resolve=>window.finishPage=()=>{
          if(body.action!=='page') throw Error('Expected page action');
          page=body.values.page;resolve({view:view(page)});
        })
        : {view:view(page)}});
      mountResource(other,{pluginId:'fixture'},'other',{request:()=>({view:view(0)})});
    })()`);
    const focusPage=label=>evaluate(`[...document.querySelectorAll('#paging button')].find(b=>b.textContent===${JSON.stringify(label)}).focus()`);
    const pageHasFocus=label=>evaluate(`document.activeElement.matches('#paging button') && document.activeElement.textContent===${JSON.stringify(label)}`);
    const stepPage=async (page, moveFocus=false)=>{
      await evaluate('window.finishPage=undefined');
      await enter();
      await wait('!!window.finishPage');
      if(moveFocus) await evaluate('document.querySelector("#other-resource button").focus()');
      await evaluate('window.finishPage()');
      await wait(`document.querySelector('#paging .extension-resource-note').textContent==='Page ${page}'`);
    };
    await wait('!!document.querySelector("#paging button") && !!document.querySelector("#other-resource button")');
    await focusPage('Next');
    await stepPage(2);
    assert.equal(await pageHasFocus('Next'),true,'middle page keeps Next focused despite its changed destination and shared action ID');
    await stepPage(3);
    assert.equal(await pageHasFocus('Previous'),true,'last page falls back to its remaining action');
    await stepPage(2,true);
    assert.equal(await evaluate('document.activeElement.matches("#other-resource button")'),true,'late page response leaves focus in the other resource');
    console.log('PASS ordinary resource pagination preserves focus, falls back at the last page, and does not steal focus from another resource');

    const addRow=i=>rows.unshift(reviewRow(`Scroll item ${i}`,'Review row'));
    for(let i=1;i<=12;i++) addRow(i);
    const drawer='document.querySelector("#workflow-test")';
    await evaluate(`Object.assign(${drawer}.style,{height:'240px',overflowY:'auto'})`);
    const row=`[...${drawer}.querySelectorAll('article')].find(row=>row.querySelector('h3').textContent==='Scroll item 2')`;
    const summary=`(${row})?.querySelector('summary')`;
    await wait(`!!(${summary})`);
    await evaluate(`window.previousSummary=${summary}; previousSummary.focus()`);
    assert.equal(await evaluate('document.activeElement===previousSummary'),true);
    addRow(13);
    await wait(`${drawer}.textContent.includes('Scroll item 13') && (${summary}) !== previousSummary`);
    assert.equal(await evaluate(`document.activeElement===(${summary})`),true,'first-page poll restores focus to the same row’s More summary');
    assert.equal(await evaluate(`(${summary}).parentElement.open`),false,'restoring summary focus does not open the menu');

    const reviewButton=`(${row}).querySelector('button')`;
    const visibleInDrawer=`(() => {
      const bounds=(${reviewButton}).getBoundingClientRect(), viewport=${drawer}.getBoundingClientRect();
      return bounds.top>=viewport.top && bounds.bottom<=viewport.bottom;
    })()`;
    await evaluate(`(${summary}).parentElement.open=true; (${reviewButton}).focus()`);
    assert.equal(await evaluate(`${drawer}.scrollTop>0 && ${visibleInDrawer}`),true,'review starts from a visible control deep in the scrolled drawer');
    await enter();
    await wait('!!'+byName('Cancel'));
    await evaluate(byName('Cancel')+'.focus()');
    await enter();
    assert.equal(await evaluate(`document.activeElement===(${reviewButton})`),true,'Cancel restores the deep row action');
    assert.equal(await evaluate(visibleInDrawer),true,'Cancel scrolls the focused action into view');
    assert.equal(requests.filter(r=>r.confirm).length,1);
    console.log('PASS resource polls preserve More focus and cancel reveals the focused row action');

    // Drive one real refresh callback per case, without waiting for the polling interval.
    const pollFocus=mode=>evaluate(`(async()=>{
      const {mountResource}=await import('/js/extensions/resource-view.js');
      const outer=document.createElement('div'), drawer=document.createElement('div'), host=document.createElement('div');
      Object.assign(outer.style,{position:'fixed',top:'20px',left:'20px',width:'300px',height:'200px',overflow:'auto'});
      Object.assign(drawer.style,{height:'140px',overflow:'auto',overflowAnchor:'none',scrollBehavior:'smooth'});
      outer.append(drawer);drawer.append(host);document.body.append(outer);
      const row=title=>({title,actions:[{id:'review',label:'Review',values:{title}}]});
      const rows=Array.from({length:12},(_,i)=>row('Item '+i));
      const target=()=>[...host.querySelectorAll('article')].find(el=>el.querySelector('h3').textContent==='Item 2').querySelector('summary');
      const mode=${JSON.stringify(mode)}, fallback=mode.startsWith('fallback');
      const actions=fallback?[{id:'page',label:'Next',values:{page:1}}]:[];
      let poll, next={actions,rows}, unmount;
      const setInterval=window.setInterval;
      try {
        window.setInterval=callback=>{poll=callback;};
        unmount=mountResource(host,{pluginId:'fixture'},'poll-focus',{request:()=>({view:next})});
      } finally {window.setInterval=setInterval;}
      try {
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const previous=target(), content=host.querySelector('.extension-resource');
        if(['same-title','ambiguous','removed'].includes(mode)) {
          const twin=row('Item 2');
          const refresh=()=>{poll();return new Promise(resolve=>requestAnimationFrame(resolve));};
          next={actions:[],rows:mode==='same-title'?[{...twin,rowId:'first'},{...twin,rowId:'second'}]:[twin,twin]};
          await refresh();
          const second=()=>host.querySelectorAll('article button')[1];
          const button=second();
          button.closest('details').open=true;
          button.focus();
          next={...next,rows:mode==='removed'?[twin]:[...next.rows,row('New item')]};
          await refresh();
          return !button.isConnected && document.activeElement===(mode==='same-title'?second():content);
        }
        previous.scrollIntoView({block:'end',behavior:'instant'});
        drawer.scrollBy({top:8,behavior:'instant'});
        if(mode==='hidden') drawer.scrollTo({top:0,behavior:'instant'});
        const visible=el=>{
          const rect=el.getBoundingClientRect(), clip=drawer.getBoundingClientRect();
          // Chromium rounds the scroll offset to a device pixel.
          return rect.top>=clip.top-1 && rect.bottom<=clip.bottom+1;
        };
        previous.focus({preventScroll:true});
        if(mode==='fallback-away') drawer.scrollBy({top:drawer.clientHeight,behavior:'instant'});
        const before=visible(previous), top=drawer.scrollTop;
        const other=document.querySelector('#other-resource button');
        if(mode==='elsewhere') other.focus({preventScroll:true});
        next={actions,rows:fallback?rows.filter(item=>item.title!=='Item 2'):
          mode==='visible'?[...rows,row('New item')]:[row('New item'),...rows]};
        // Sample in the replacement's mutation microtask, before a smooth scroll could reveal it.
        return await new Promise(resolve=>{
          const observer=new MutationObserver(()=>{
            observer.disconnect();
            if(fallback) {
              const page=host.querySelector('[data-resource-action="page"]');
              return resolve({before,focused:document.activeElement===page,visible:visible(page),scrolled:drawer.scrollTop!==top});
            }
            const replacement=target();
            resolve({before,replaced:replacement!==previous,focused:document.activeElement===(mode==='elsewhere'?other:replacement),
              visible:visible(replacement),scrolled:drawer.scrollTop!==top,closed:!replacement.parentElement.open});
          });
          observer.observe(content,{childList:true});
          poll();
        });
      } finally {unmount();outer.remove();}
    })()`);
    assert.equal(await pollFocus('same-title'),true,'poll keeps the focused action on its row despite duplicate titles');
    assert.equal(await pollFocus('ambiguous'),true,'no arbitrary row is focused without a unique identity');
    assert.equal(await pollFocus('removed'),true,'removing one of two indistinguishable rows cannot transfer focus');
    assert.deepEqual(await pollFocus('displaced'),{before:true,replaced:true,focused:true,visible:true,scrolled:true,closed:true},
      'when a first-page insert pushes More below the drawer edge, the focused replacement is revealed immediately');
    assert.deepEqual(await pollFocus('visible'),{before:true,replaced:true,focused:true,visible:true,scrolled:false,closed:true});
    assert.deepEqual(await pollFocus('hidden'),{before:false,replaced:true,focused:true,visible:false,scrolled:false,closed:true});
    assert.deepEqual(await pollFocus('elsewhere'),{before:true,replaced:true,focused:true,visible:false,scrolled:false,closed:true});
    console.log('PASS poll focus reveals a displaced More summary immediately, without unnecessary scrolling or stealing focus');
    assert.deepEqual(await pollFocus('fallback-away'),{before:false,focused:true,visible:false,scrolled:false},
      'removing a row after the user scrolled away preserves the reading position');
    assert.deepEqual(await pollFocus('fallback'),{before:true,focused:true,visible:true,scrolled:true},
      'removing a visibly focused row immediately reveals the fallback page action');
    console.log('PASS polling removes a focused row and reveals the fallback only when focus was visible');
  } catch(error){console.error(error);process.exitCode=1;}
  finally{
    win?.destroy();controller.abort();
    if(server) {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
    fs.rmSync(dir,{recursive:true,force:true});clearTimeout(timeout);app.exit(process.exitCode||0);
  }
});
