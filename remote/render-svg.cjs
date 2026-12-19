const assert=require('node:assert/strict');
(async()=>{for(const engine of ['webkit','chromium']){
 const b=await require('playwright')[engine].launch();
 try {
 const p=await b.newPage();p.on('pageerror',console.error);p.on('console',m=>console.log(m.text()));
 await p.route('http://localhost/**',r=>r.request().url().includes('/artifact?')?r.fulfill({...(process.env.SVG_FIXTURE?{path:process.env.SVG_FIXTURE}:{body:'<svg xmlns="http://www.w3.org/2000/svg" width="960" height="425"><rect width="100" height="80"/></svg>'}),contentType:'application/octet-stream'}):r.fulfill({contentType:'text/html',body:'<article class="message reply"><span class="artifact-image" data-artifact-ref="路径判例.svg"></span></article>'}));
 await p.goto('http://localhost/');await p.evaluate(()=>window.marked={use(){}});
 for(const path of ['image-resources','artifact-images','reply-share-render'])await p.addScriptTag({path:`${__dirname}/public/${path}.js`});
 await p.evaluate(()=>AsHubArtifactImages.hydrate(document.body,{scope:'test',lang:'zh',current:()=>true,resolve:id=>'/artifact?path='+encodeURIComponent(id)}));
 await p.waitForSelector('button:enabled',{timeout:5000});
 const result=await p.evaluate(async()=>{const img=document.querySelector('img');if(!img)return document.body.innerText;const [png]=await renderReplyPages(document.querySelector('article'));return [img.naturalWidth,img.naturalHeight,png.type]});console.log(engine,result);assert.deepEqual(result,[960,425,'image/png']);
 }finally{await b.close()}
}})().catch(e=>{console.error(e);process.exitCode=1});
