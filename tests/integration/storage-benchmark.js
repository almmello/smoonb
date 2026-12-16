// Synthetic loopback. Start a fresh process for each size and build.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const {walk}=require('../../src/commands/restore/storage-reader');
const h = require('../../src/commands/backup/storage-export');
const hash = data => createHash('sha256').update(data).digest('hex');
const clock = () => Number(process.hrtime.bigint()/1000000n);
const count = Number(process.argv[2]);
const latency = Number(process.argv[3] || 0);
assert(Number.isSafeInteger(count) && count>0 && latency>=0);
const payload = i => i%37===0 ? Buffer.alloc(0) : i%101===0 ? Buffer.alloc(32768,i%256) : Buffer.from('item-'+i);
const name = i => 'page/'+i;
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'smoonb-bench-'));
  let requests=0, active=0, peak=0, connections=0, bytes=0;
  const server=http.createServer((req,res)=>{
    ++requests;
    peak=Math.max(peak,++active);
    const data=payload(Number(req.url.split('/').pop()));
    const send=()=>{ --active;res.writeHead(200,{'Content-Length':data.length});res.end(data); };
    if (latency) setTimeout(send,latency); else send();
  });
  server.on('connection',()=>connections++);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    const start=clock();
    const items=Array.from({length:count},(_,i)=>name(i));
    const url='http://127.0.0.1:'+server.address().port;
    const entries=[];
    async function one(n,retryOptions) {
      const file=h.stagePath(root,'test',n);
      const r=await h.downloadObject({url,key:'loopback',bucket:'test',name:n,destination:file,retryOptions});
      assert.equal(r.sha256,hash(payload(Number(n.slice(5)))));
      entries.push({name:n,file,bytes:r.bytes,sha256:r.sha256});
      bytes+=r.bytes;
    }
    if (h.transferPool) await h.transferPool(items,one);
    else for (const n of items) await one(n);
    assert.equal(requests,count);
    const downloaded=clock();
    const zip=path.join(root,'test.zip');
    await h.writeArchive(zip,entries);
    const written=clock();
    const objects=items.map((n,i)=>({bucket_id:'page',name:String(i),metadata:{size:payload(i).length}}));
    let verified=0;
    await walk({archive:zip,sourceProjectId:'project',objects},async(o,read)=>{
      assert.equal((await read()).digest,hash(payload(Number(o.name))));
      verified++;
    });
    assert.equal(verified,count);
    const checked=clock();
    const usage=process.resourceUsage();
    console.log(JSON.stringify({version:require('../../package.json').version,node:process.version,count,latency,requests,connections,peak,bytes,zipBytes:(await fs.stat(zip)).size,downloadMs:downloaded-start,zipMs:written-downloaded,verifyMs:checked-written,elapsedMs:checked-start,cpuMs:Math.round((usage.userCPUTime+usage.systemCPUTime)/1000),maxRssKiB:usage.maxRSS,verified:count}));
  } finally {
    server.closeAllConnections();server.close();
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    await fs.rm(root,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
