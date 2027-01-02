const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const electron = require('electron');
const { app, BrowserWindow, nativeImage } = electron;
const { createBrowserPages } = require('../electron/browser-pages.cjs');
// Hosted macOS runners can block hardware WebGL. Render this local fixture
// with ANGLE's software backend there; keep testing the actual WebGL pixels.
if (process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true') {
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
}
const root = fs.mkdtempSync(path.join(os.tmpdir(),'alpha-vision-test-'));
app.setPath('userData', path.join(root,'profile'));
function sampleFrame(name,shot) {
  if (process.env.ASHUB_VISUAL_DIR) fs.writeFileSync(path.join(process.env.ASHUB_VISUAL_DIR,`chart-${name}.png`),Buffer.from(shot.png,'base64'),{flag:'wx'});
}
const timeout = setTimeout(() => {console.error('Browser vision timeout');app.exit(1);}, 90000);
const id = 'chart', origin = 'https://chart.example';
const html = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:#222}canvas{position:absolute;left:20px;top:20px}#gl{top:245px}
button,input,iframe,#private{position:absolute;left:180px;top:250px;width:120px;height:30px;border:none;background:#000}
input{top:290px;color:white}iframe{top:330px}#private{top:370px}</style>
<canvas id="chart" width="560" height="200" aria-label="OHLC chart"></canvas>
<canvas id="gl" width="120" height="80" aria-label="Volume"></canvas>
<button id="next" style="color:white">Next bar</button><input type="password" value="fixture">
<iframe srcdoc="<body style='background:red'>"></iframe><div id="private" data-private></div>
<svg role="img" aria-label="Plot" style="position:absolute;left:360px;top:330px;width:100px;height:90px"><rect fill="red" width="100" height="90"/></svg>
<script>
const context=chart.getContext('2d');let n=0;
function draw(){
  context.fillStyle='#000';context.fillRect(0,0,560,200);
  context.fillStyle='#00ff00';context.fillRect(530,10,4,28);context.fillRect(531,0,1,50);
  for(let i=0;i<=n;i++){
    const y=50+Math.round(28*Math.sin(i/8)),x=10+i*5;
    context.fillStyle=i%2?'#00ff00':'#0000ff';context.fillRect(x,y,4,28);context.fillRect(x+1,y-10,1,50);
    context.fillRect(x,190-i%21,4,10+i%21);
  }
  context.fillStyle='white';context.font='14px sans-serif';context.fillText('09:30    Bar '+n,10,155);context.fillText('104.5',515,60);
}
draw(); next.onclick=()=>{n++;draw()};
const webgl=gl.getContext('webgl');webgl.clearColor(1,0,0,1);webgl.clear(webgl.COLOR_BUFFER_BIT);
window.log=[];for(const type of ['mousemove','click','contextmenu','dblclick','wheel','mousedown','mouseup'])
  chart.addEventListener(type,e=>{log.push([type,e.clientX,e.clientY,e.deltaY??0]); if(type==='mousemove'){
   context.fillStyle='#fff';context.fillRect(e.offsetX,0,1,200);context.fillText('C: 104.5',210,130);
  }});
</script>`;
const hash = data => createHash('sha256').update(data).digest('hex');
const area = {x:20, y:20, width:560, height:200};
function pixels(shot) {
  const image = nativeImage.createFromBuffer(Buffer.from(shot.png,'base64'));
  const { width, height } = image.getSize();
  assert.deepEqual([width,height],[shot.meta.width,shot.meta.height]);
  const buf=image.toBitmap();
  return (x,y) => {
    const i=(y*width+x)*4;
    return [buf[i+2],buf[i+1],buf[i]];
  };
}
app.whenReady().then(async()=>{
  const service = createBrowserPages({electron,resolvePublic:async()=>true});
  const abort = new AbortController();
  service.enable('builtin',abort.signal,true);
  const prompts=[];
  let decision=()=>true;
  const pages = service.bind(id, 'builtin', preview=>{prompts.push(preview);return decision(preview);},root);
  const partition = 'persist:ashub-browser-'+hash(id+'\0'+origin);
  electron.session.fromPartition(partition).protocol.handle('https',()=>new Response(html,{headers:{'content-type':'text/html'}}));
  // A visible fixture can receive a trusted mousemove on mount before the
  // first tool call. Keep the compositor active below without desktop input.
  const win=new BrowserWindow({width:860,height:680,show:false});
  const mount = width => service.mount(win,id,{x:0,y:0,width,height:550});
  const shot = (opts={},signal) => pages.run({op:'screenshot', ...opts},signal);
  const point = (s,action='hover',args={}) => pages.run({op:'pointer',snapshot:s.meta.snapshot,action,x:100,y:100,...args});
  const observe=()=>pages.run({op:'observe'});
  try {
    await win.loadURL('about:blank');
    decision=()=>false;
    await assert.rejects(pages.run({op:'open',url:origin}),/denied/);
    await assert.rejects(shot(),/Open a browser/);
    decision=()=>true;
    await pages.run({op:'open',url:origin});
    assert.equal(service.status(id).vision,true);
    await assert.rejects(shot(),/Show the current web pane/);
    // A failed virtual viewport clear must not admit captures or strand the next mount.
    const guest=electron.webContents.fromId(service.status(id).pageId), js=s=>guest.executeJavaScript(s);
    const send=guest.debugger.sendCommand.bind(guest.debugger), gates=[Promise.withResolvers(),Promise.withResolvers()];
    let clears=0;
    guest.debugger.sendCommand=async (method,args)=>{
      if(method==='Emulation.clearDeviceMetricsOverride' && ++clears<=2) {
        await gates[clears-1].promise;throw Error('fixture: clear failed');
      }
      return send(method,args);
    };
    mount(760);mount(760);
    await assert.rejects(shot(),/Show the current web pane/);
    gates[0].resolve();await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(shot(),/Show the current web pane/);
    assert.equal(clears,1);
    service.detach(win);mount(760);assert.equal(clears,2);
    // A second clear is still pending when the user switches away and back.
    service.detach(win);mount(760);assert.equal(clears,3);
    guest.debugger.sendCommand=send;
    assert.equal(win.contentView.children[0].webContents,guest);
    // An occluded test window otherwise suspends the guest's animation frames.
    guest.setBackgroundThrottling(false);
    const settle=()=>js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await settle();
    assert(await js('!!webgl'));
    gates[1].resolve();await new Promise(resolve=>setImmediate(resolve));
    const full=await shot();
    assert.deepEqual(full.meta.viewport,{width:760,height:550});
    const color=pixels(full);
    assert(color(70,270)[0]>200 && color(70,270)[1]<80,'WebGL composited into the screenshot');
    for(const y of [305,345,385]) assert.deepEqual(color(230,y),[255,255,255]);
    const boxes=await observe(), item=name=>boxes.items.find(i=>i.name===name);
    const plot=item('Plot');
    assert(plot?.ref && plot.screenshotOnly);
    const svg=await shot({ref:plot.ref});
    assert.deepEqual(svg.meta.region,{x:360,y:330,width:100,height:90});
    assert(pixels(svg)(50,45)[0]>200);
    await assert.rejects(pages.run({op:'click',ref:plot.ref}),/screenshots only/);
    const chart=item('OHLC chart');
    assert(chart?.ref && chart.screenshotOnly,JSON.stringify(boxes));
    await assert.rejects(pages.run({op:'click',ref:chart.ref}),/screenshots only/);
    // A late node lookup must not block a subsequent read or publish a frame.
    const lookup=Promise.withResolvers(), release=Promise.withResolvers(), stop=new AbortController();
    guest.debugger.sendCommand=async(method,args)=>{
      const result=await send(method,args);
      if(method==='DOM.resolveNode'){lookup.resolve();await release.promise;}
      return result;
    };
    try {
      const held=shot({ref:chart.ref},stop.signal);
      await lookup.promise;stop.abort();
      await assert.rejects(Promise.race([held, new Promise((_,reject)=>setTimeout(()=>reject(Error('stalled node lookup')),500))]), /abort/i);
    } finally { guest.debugger.sendCommand=send;release.resolve(); }
    const hd=await shot({ref:chart.ref,scale:2});
    assert.deepEqual(hd.meta.region,area);
    assert.equal(hd.meta.width,1120);assert.equal(hd.meta.height,400);
    assert(pixels(hd)(24,120)[2]>180);
    const mask={x:80,y:50,width:80,height:70};
    const masked=await shot({region:area,scale:2,masks:[mask]});
    assert.deepEqual(pixels(masked)(150,100),[255,255,255]);
    await assert.rejects(point(masked,'click',{x:150}),/Masked/);
    const unchanged=await shot({reuse:true,ifChanged:true,waitMs:50});
    assert.equal(unchanged.status,'unchanged');assert(!unchanged.png);
    for (const opts of [{region:{...area,x:-1}},{region:{...area,width:1000}},{scale:8},{masks:[null]},{ref:chart.ref,region:area},{waitMs:2}])
      await assert.rejects(shot(opts));
    assert.equal(prompts.length,2,'one denied and one approved site grant, no extra screenshot grant');
    console.log('PASS viewport, WebGL, 2x CSS crop, AX canvas, automatic/private masks, unchanged suppression, bounds and site approval');
    const save = () => pages.run({op:'saveScreenshot',snapshot:masked.meta.snapshot});
    await assert.rejects(shot({saveSnapshot:masked.meta.snapshot}), /read-only/);
    await assert.rejects(pages.run({op:'saveScreenshot',snapshot:full.meta.snapshot}), /expired/);
    decision=()=> 'automatic';
    await assert.rejects(save(),/denied/);
    assert.equal(fs.readdirSync(root).filter(f=>f.endsWith('.png')).length,0);
    decision=()=>true;
    const saved=await save();
    assert(prompts.at(-1).manualOnly);assert.equal(path.dirname(saved.path),fs.realpathSync(root));
    assert.equal(hash(fs.readFileSync(saved.path)),saved.sha256);assert.equal(saved.sha256,hash(Buffer.from(masked.png,'base64')));
    await assert.rejects(save(),/EEXIST/);
    await assert.rejects(point(full),/expired/);
    const next=await shot();
    await assert.rejects(point(next,'click',{x:214,y:260}),/unobstructed canvas/);
    assert.equal(await js('n'),0);
    const denied=await shot({region:area});
    decision=()=>false;
    await assert.rejects(point(denied),/denied/);
    assert(prompts.at(-1).manualOnly);
    await assert.rejects(point(denied),/expired/);
    const moved=await shot();
    decision=async()=>{await js('chart.style.left="21px"');return true;};
    await assert.rejects(point(moved),/changed/);
    assert.deepEqual(await js('log'),[]);
    await js('chart.style.left="20px"');await settle();
    const redrawn=await shot();
    await js('context.fillStyle="red";context.fillRect(200,100,70,30)');await settle();
    await assert.rejects(point(redrawn),/changed/);
    decision=()=>true;
    const source=await shot({ref:chart.ref,scale:2});
    assert.deepEqual(source.meta.region,area);
    const hover=await point(source);
    assert.equal(hover.status,'dispatched');assert.equal(hover.verified,false);
    assert.deepEqual(await js('log.at(-1)'),['mousemove',70,70,0]);
    await settle();
    const crosshair=await shot({reuse:true,ifChanged:true});
    assert(pixels(crosshair)(100,200)[0]>150);
    assert.deepEqual(crosshair.meta.region,area);
    sampleFrame('hover',crosshair);
    await assert.rejects(point(source),/expired/);
    await assert.rejects(pages.run({op:'click',ref:item('Next bar').ref}),/Expired/);
    await js('window.oldChart=chart;chart.replaceWith(chart.cloneNode())');await settle();
    await assert.rejects(shot({reuse:true}));
    await js('chart.replaceWith(oldChart)');await settle();
    for(const [action,check,extras] of [['click','click'],['double_click','dblclick'],['right_click','contextmenu'],
        ['drag','mouseup',{endX:220,endY:110}],['wheel','wheel',{deltaY:-120}]]) {
      const s=await shot({region:area});
      await point(s,action,extras);
      assert.equal(await js('log.at(-1)[0]'),check);
      await settle();
    }
    assert.equal(await js('log.at(-1)[3]'),-120);
    // A cancelled pointerdown suppresses compatibility mouse moves during
    // dragging, not pointer events or a separately requested click.
    await js(`window.moves=0; log.length=0; chart.onpointermove=()=>moves++;
      chart.onpointerdown=e=>e.preventDefault(); void 0`);
    await settle();
    await point(await shot(),'drag',{endX:140,endY:120});
    assert(await js('moves>0'));
    assert.deepEqual(await js('log.splice(0)'),[]);
    await point(await shot(),'click');
    assert.deepEqual(await js('log.splice(0).map(e=>e[0])'),['click']);
    const interruptedRef=(await observe()).items.find(i=>i.name==='Next bar').ref;
    await js('chart.onpointermove=null;chart.onpointerdown=()=>chart.hidden=true;void 0');await settle();
    const interrupted=await shot();
    await assert.rejects(point(interrupted,'click'),/gesture interrupted/);
    assert(await js('chart.hidden'));
    await assert.rejects(point(interrupted,'click'),/expired/);
    await assert.rejects(pages.run({op:'click',ref:interruptedRef}),/Expired/);
    await js('chart.hidden=false;chart.onpointerdown=null');await settle();
    console.log('PASS approved PNG matches masked bytes, stale/partial input invalidation, cancelled drag and single-use hover/click/double/right/drag/wheel');
    const old=await shot();
    service.control(id,'manual',guest.id);
    await assert.rejects(shot(),/Manual/);
    service.control(id,'resume',guest.id);
    await assert.rejects(point(old),/expired/);
    const stale=await shot();mount(700);
    await assert.rejects(point(stale),/expired/);await settle();
    guest.setZoomFactor(1.25); await settle();
    const zoomed=await shot({region:{x:20,y:20,width:320,height:200},scale:2});
    assert(pixels(zoomed)(24,120)[2]>180);
    guest.setZoomFactor(1);await settle();
    const pending=shot({region:area});service.control(id,'vision-off',guest.id);
    await assert.rejects(pending);await assert.rejects(shot(),/vision is off/);
    service.control(id,'vision-on',guest.id);
    const before=await shot();await js('history.pushState(null,"","#new")');await settle();
    await assert.rejects(point(before),/expired/);
    await assert.rejects(service.bind(id,'builtin',()=>true).run({op:'screenshot'}),/another activation/);
    await assert.rejects(service.bind('other','builtin',()=>true).run({op:'screenshot'}),/Open a browser/);
    console.log('PASS manual handoff/resume, resize, 125% page zoom, revocation in flight, navigation, owner isolation');
    // Match the same filter footprint on Retina: a wide solid patch has no edge sharpening.
    const original=(await guest.capturePage()).resize({width:700,height:550,quality:'best'});
    const at=4*(700*40+552);
    const green=[...original.toBitmap().subarray(at,at+3)].reverse();
    assert(green[1]>200 && green[1]>green[0]+100 && green[1]>green[2]+100,`reference green: ${green}`);
    // Seed ifChanged with the same crop. After navigation the first read
    // could otherwise accept a pre-click surface as a new image.
    const initial=pixels(await shot({region:area}));
    assert(initial(12,195)[2]>170 && initial(17,195).every(c=>c<30),'exact volume boundary 0');
    const started=performance.now(), sizes=[], rss=[], seen=new Set();
    for(let i=1;i<=100;i++) {
      const ref=(await observe()).items.find(item=>item.name==='Next bar').ref;
      await pages.run({op:'click',ref});
      const s=await shot({region:area,ifChanged:true,waitMs:250});
      assert(s.png,'missing changed frame '+i);
      if (i >= 99) sampleFrame(i,s);
      const sample=pixels(s), pixel=sample(12+i*5,60+Math.round(28*Math.sin(i/8)));
      assert(sample(12+i*5,195)[i%2?1:2]>170 && sample(17+i*5,195).every(c=>c<30),'exact volume boundary '+i);
      if (i%2) assert.deepEqual(pixel,green,`green bar ${i} vs original guest swatch`);
      else assert(pixel[2]>170 && pixel[0]<100 && pixel[1]<100,`misaligned blue bar ${i}: ${pixel}`);
      assert.equal(await js('n'),i);
      seen.add(hash(s.png));sizes.push(s.png.length);rss.push(process.memoryUsage().rss);
    }
    assert.equal(seen.size,100);
    assert.equal((await shot({reuse:true,ifChanged:true})).status,'unchanged');
    console.log('PASS 100 distinct frames, 100 verified steps',JSON.stringify({ms:Math.round(performance.now()-started),base64Bytes:sizes.reduce((a,b)=>a+b),maxBase64:Math.max(...sizes),rssMiB:[rss[0],Math.max(...rss),rss.at(-1)].map(n=>Math.round(n/1048576))}));
    service.control(id,'vision-off',guest.id);
    service.control(id,'close',guest.id);
    await pages.run({op:'open',url:origin});
    assert.equal(service.status(id).vision,false,'closing and reopening must not silently undo opt-out');
    await assert.rejects(shot(),/vision is off/);
    abort.abort();assert.equal(service.status(id),null);await assert.rejects(shot(),/disabled/);
    const external = new AbortController();
    service.enable('third-party',external.signal);
    const legacy=service.bind(id,'third-party',()=>true,root);
    await legacy.run({op:'open',url:origin});mount(700);
    service.control(id,'vision-on',service.status(id).pageId);
    assert(!('vision' in service.status(id)));
    await assert.rejects(legacy.run({op:'screenshot'}),/vision is off/);
    external.abort();
    console.log('PASS opt-out across reopen, no inherited capture access for third-party browser plugins');
  } finally {
    service.close();win.destroy();clearTimeout(timeout);
    // Keep Chromium's live profile until exit, but leave no exported evidence in it.
    for (const file of fs.readdirSync(root)) if (/^browser-[0-9a-f-]{36}\.png$/.test(file)) fs.unlinkSync(path.join(root,file));
  }
}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1);});
