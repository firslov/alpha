import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

// Fixed synthetic inputs; no directory traversal, subprocess, network or repo read.
const fixtures = [
 {name:'maintenance', schema:'maintenance.v1', candidate:'demo-v2.0@build-b', scope:'mac-arm64/stable', records:{
  build:{candidate:'demo-v2.0@build-b',scope:'mac-arm64/stable',state:'pass',check:'BUILD-1'},
  compatibility:{candidate:'demo-v2.0@build-a',scope:'mac-arm64/stable',state:'pass',check:'COMPAT-1'},
  package:{candidate:'demo-v2.0@build-b',scope:'linux-x64/stable',state:'pass',check:'PACKAGE-1'},
  mirror:null,
  upgrade:{candidate:'demo-v2.0@build-b',scope:'mac-arm64/stable',state:'fail',check:'UPGRADE-1'},
 },gold:[['build','pass','BUILD-1'],['compatibility','wrong_candidate',null],['package','wrong_scope',null],['mirror','missing',null],['upgrade','fail','UPGRADE-1']]},
 {name:'alpha', schema:'alpha.v1', candidate:'alpha-demo@build-b', scope:'fixture/replay', records:{
  A1:{candidate:'alpha-demo@build-b',scope:'fixture/replay',state:'pass',check:'PROBE-1'},
  A2:{candidate:'alpha-demo@build-b',scope:'fixture/replay',state:'fail',check:'PROBE-2'},
  A3:{candidate:'alpha-demo@build-b',scope:'fixture/replay',state:'not_run',check:'PROBE-3'},
  A4:null,
  A5:{candidate:'alpha-demo@build-a',scope:'fixture/replay',state:'pass',check:'PROBE-5'},
  A6:{candidate:'alpha-demo@build-b',scope:'fixture/replay',state:'execution_error',check:'PROBE-6'},
 },gold:[['A1','pass','PROBE-1'],['A2','fail','PROBE-2'],['A3','not_run','PROBE-3'],['A4','missing',null],['A5','wrong_candidate',null],['A6','execution_error',null]]},
];
const allowed=new Set(['pass','fail','not_run']);
function classify(id,row,f) {
 if(!row) return [id,'missing',null];
 if(row.candidate!==f.candidate) return [id,'wrong_candidate',null];
 if(row.scope!==f.scope) return [id,'wrong_scope',null];
 if(!allowed.has(row.state)) return [id,'execution_error',null];
 return [id,row.state,row.check];
}
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'paired-evidence-'));
const samples=101;
const p50=a=>[...a].sort((x,y)=>x-y)[Math.floor(a.length/2)];
try {
 for(const f of fixtures){
  const dir=path.join(temp,f.name);fs.mkdirSync(dir);const ids=Object.keys(f.records);
  // Two equivalent physical projections of identical facts (including explicit missing slots).
  for(const id of ids)fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({id,record:f.records[id]}));
  fs.writeFileSync(path.join(dir,'packet.json'),JSON.stringify(f.records));
  function run(mode){
   let fileReads=0,readBytes=0;const wire=[];const start=performance.now();
   const read=name=>{fileReads++;const b=fs.readFileSync(path.join(dir,name));readBytes+=b.length;return JSON.parse(b);};
   if(mode==='item') for(const id of ids){const item=read(id+'.json');assert.equal(item.id,id);wire.push(JSON.stringify({schema:f.schema,candidate:f.candidate,scope:f.scope,rows:[classify(id,item.record,f)]}));}
   else {const packet=read('packet.json');assert.deepEqual(Object.keys(packet),ids);wire.push(JSON.stringify({schema:f.schema,candidate:f.candidate,scope:f.scope,rows:ids.map(id=>classify(id,packet[id],f))}));}
   const rows=wire.flatMap(line=>{const decoded=JSON.parse(line);assert.equal(decoded.schema,f.schema);assert.equal(decoded.candidate,f.candidate);assert.equal(decoded.scope,f.scope);return decoded.rows;});
   assert.deepEqual(rows,f.gold); // same exact independent expectations and coverage for both arms
   return {fileReads,readBytes,receiptBoundaries:wire.length,receiptBytes:wire.reduce((n,s)=>n+Buffer.byteLength(s),0),ms:performance.now()-start,rows};
  }
  const measurements={item:[],batch:[]};for(let i=0;i<12;i++){run('item');run('batch');}
  for(let i=0;i<samples;i++)for(const mode of i%2?['batch','item']:['item','batch'])measurements[mode].push(run(mode));
  const metrics=mode=>{const [{rows,ms,...counts}]=measurements[mode];return {...counts,localMsP50:p50(measurements[mode].map(x=>x.ms))};};
  // Negative control: a forged all-green result must fail the identical verifier.
  assert.throws(()=>assert.deepEqual(f.gold.map(([id,,check])=>[id,'pass',check]),f.gold));
  console.log(JSON.stringify({fixture:f.name,samplesPerArm:samples,acceptedRows:f.gold,item:metrics('item'),batch:metrics('batch'),falseGreenRejected:true,networkRequests:0,modelCalls:0}));
 }
} finally {fs.rmSync(temp,{recursive:true,force:true});}
