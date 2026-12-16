const {test} = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout:pause} = require('node:timers/promises');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const h = require('../src/commands/backup/storage-export');

test('lanes ramp gradually, honor ceilings and drain after a cancellation', async () => {
  const data = Array.from({length:150},(_,i)=>i);
  const seen = new Set();
  const summary = await h.transferPool(data,async n=>{
    await pause(1);
    assert(!seen.has(n));
    seen.add(n);
    return {bytes:10};
  },{ceiling:6});
  assert.equal(summary.completed,150);
  assert.equal(summary.bytes,1500);
  assert.equal(summary.peak,6);
  const abort = new global.AbortController();
  let starts=0;
  await assert.rejects(h.transferPool(data,async ()=>{
    starts++;abort.abort();
  },{signal:abort.signal}),{name:'AbortError'});
  assert(starts<=2);
  for (const ceiling of [0,-1,NaN,1.2,33]) await assert.rejects(h.transferPool(data,async()=>{}, {ceiling}),/invalid_concurrency/);
});
test('backoff handles Retry-After in seconds and date form, drains the origin, bounds retries',async()=>{
  const fault = value => h.httpFault(429, { get:()=>value });
  const date = new Date(Date.now()+9000).toUTCString();
  assert(fault(date).retryAfterMs > 5000);
  let now=0;
  const calls=[];
  const summary=await h.transferPool([1,2,3],async (n,options)=>{
    return h.retry(async()=>{
      calls.push([n,now]);
      if(calls.length===1) throw fault('5');
      return {bytes:1};
    },options);
  },{clock:()=>now,sleep:async ms=>{now+=ms;}});
  assert.equal(summary.retries,1);
  assert.equal(calls.length,4);
  assert(calls.find(([n])=>n===3)[1]>=5000);
  await assert.rejects(h.transferPool([1,2],(n,opts)=>h.retry(async()=>{throw fault('300');},opts)),/http_error/);
  let tries=0;
  await assert.rejects(h.retry(async()=>{tries++;throw h.fault('network_error');},{sleep:async()=>{}}));
  assert.equal(tries,4);
});
test('a partial HTTP response or modified staged file cannot become a successful archive',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'smoonb-integrity-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'file');
  const options={url:'https://example.invalid',key:'unused',bucket:'test',name:'ação #%?.txt',destination};
  await assert.rejects(h.downloadObject({...options,fetchImpl:async()=>new Response('bad',{status:206})}),e=>e.status===206);
  const data=await h.downloadObject({...options,fetchImpl:async()=>new Response('abc')});
  await fs.writeFile(destination,'xyz');
  const final=path.join(root,'backup.zip');
  await assert.rejects(h.writeArchive(final,[{name:'test',file:destination,...data}]),/archive_failed/);
  await assert.rejects(fs.access(final));
  assert.equal(await fs.readFile(destination,'utf8'),'xyz');
});
