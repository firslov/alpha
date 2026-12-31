const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
(async()=>{
 for(const engine of [chromium,webkit]){
  const b=await engine.launch();
  try{
   for(const mode of ['system','dark','light','blue','legacy']){
    const dark=mode==='light'||mode==='blue';
    const color=dark?'#272824':'#f4f2ec';
    const p=await b.newPage({viewport:{width:320,height:680},serviceWorkers:'block',colorScheme:dark?'dark':'light'});
    p.setDefaultTimeout(4000);
    await p.addInitScript(m=>localStorage.setItem('ashub-mobile-theme',m),mode);
    if(mode==='legacy') await p.addInitScript(()=>{
      const match=window.matchMedia.bind(window);
      window.matchMedia=query=>{
        const mq=match(query);
        return { get matches(){return mq.matches}, addListener:fn=>mq.addEventListener('change',fn) };
      };
    });
    const gate=Promise.withResolvers();
    await p.route('**/*',async r=>{
     const f=new URL(r.request().url()).pathname.slice(8);
     if(f==='app.js') await gate.promise;
     if(f.startsWith('api/'))return r.abort();
     await r.fulfill({path:'remote/public/'+(f||'index.html')}).catch(()=>r.abort());
    });
    await p.goto('https://example.invalid/mobile/',{waitUntil:'commit'});
    const check=c=>p.waitForFunction(x=>document.querySelector('meta[name=theme-color]')?.content===x &&
      document.querySelector('meta[name=apple-mobile-web-app-status-bar-style]')?.content===(x==='#272824'?'black-translucent':'default') &&
      getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()===x,c);
    await check(color);
    const boot=p.waitForRequest('**/api/me',{timeout:5000});
    gate.resolve();await Promise.all([boot,p.waitForLoadState()]);
    await check(color);
    assert.equal(await p.locator('#auth-theme,#theme,#selection-theme').count(),0);
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'320px page must not overflow');
    await p.emulateMedia({colorScheme:dark?'light':'dark'});const expected=dark?'#f4f2ec':'#272824';await check(expected);
    await p.evaluate(()=>{document.querySelector('meta[name=theme-color]').content='#000';window.dispatchEvent(new Event('pageshow'))});
    await check(expected);
    if(mode==='legacy'||mode==='system') {
      await p.evaluate(()=>{session='aaaaaa';menu(false)});
      assert(await p.evaluate(()=>document.querySelector('#sidebar').inert));
      await p.setViewportSize({width:844,height:390});
      await p.waitForFunction(()=>!document.querySelector('#sidebar').inert);
      await p.setViewportSize({width:320,height:680});
      await p.waitForFunction(()=>document.querySelector('#sidebar').inert);
    }
    console.log(engine.name(),mode,'OK');await p.close();
   }
  }finally{await b.close()}
 }
})();
