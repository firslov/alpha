const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),assert=require('node:assert/strict');
const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'alpha-svg-'));
app.setPath('userData',tmp);
app.whenReady().then(async()=>{
 const {serveArtifact}=await import('../dist/artifacts.js');
 const root=process.env.SVG_TEST_ROOT||tmp;
 const name=process.env.SVG_TEST_PATH||'中文 空格 #%.SVG';
 fs.writeFileSync(path.join(tmp,'中文 空格 #%.SVG'),'<svg xmlns="http://www.w3.org/2000/svg" width="960" height="425"><rect width="80" height="50"/></svg>');
 const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/'){res.setHeader('Content-Type','text/html');res.end('<body></body>');return;}
  return serveArtifact(req,res,root,url.searchParams.get('path'));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const win=new BrowserWindow({show:false});
 try{
  await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
  const src='/abcd/artifacts?path='+encodeURIComponent(name);
  const result=await win.webContents.executeJavaScript(`(async()=>{
    const src=${JSON.stringify(src)}, img=new Image();document.body.append(img);img.src=src;await img.decode();
    const file=await fetch(src);return [img.naturalWidth,img.naturalHeight,file.headers.get('content-type'),file.headers.get('content-disposition').split(';')[0],(await fetch(src+'&version=stale')).status,(await fetch('/abcd/artifacts?path=../outside.svg')).status];
  })()`);
  assert.deepEqual(result,[960,425,'application/octet-stream','attachment',409,403]);console.log('PASS',result);
 }finally{win.destroy();server.close();}
}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
