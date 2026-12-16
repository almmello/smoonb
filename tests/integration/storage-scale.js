// Local HTTP + real disk/ZIP64. No Supabase credentials or private fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const {walk} = require('../../src/commands/restore/storage-reader');
const { downloadObject, writeArchive } = require('../../src/commands/backup/storage-export');

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smoonb-storage-scale-'));
  const chunk = Buffer.alloc(64 * 1024, 'x');
  const chunks = 1024; // 64 MiB payload generated incrementally.
  const digest = createHash('sha256');
  for (let i = 0; i < chunks; i++) digest.update(chunk);
  const expectedHash = digest.digest('hex');
  const server = http.createServer(async (_req, res) => {
    res.writeHead(200, {'Content-Length': chunk.length * chunks});
    try {
      for (let i = 0; i < chunks; i++) if (!res.write(chunk)) await once(res, 'drain');
      res.end();
    } catch { res.destroy(); }
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const file = path.join(root, 'large');
    const receipt = await downloadObject({url:`http://127.0.0.1:${server.address().port}`,key:'local-fixture',bucket:'b',name:'large',destination:file});
    assert.equal(receipt.bytes, chunk.length * chunks); assert.equal(receipt.sha256, expectedHash);
    const empty = path.join(root, 'empty'); await fs.writeFile(empty, '');
    const entries = Array.from({length:65536}, (_, i) => ({name:`project/bucket/empty-${i}`,file:empty,bytes:0}));
    entries.push({name:'project/bucket/large',file,bytes:receipt.bytes});
    const zip = path.join(root, 'scale.zip');
    await writeArchive(zip, entries);
    const objects=entries.map(e=>({bucket_id:'bucket',name:e.name.slice('project/bucket/'.length),metadata:{size:e.bytes}}));
    let checked=0;
    await walk({objects,archive:zip,sourceProjectId:'project'},async (o,read)=>{
      const file=await read();
      if (o.name==='large') assert.equal(file.digest,expectedHash);
      else assert.equal(file.size,0);
      checked++;
    });
    assert.equal(checked,entries.length);
    console.log(JSON.stringify({success:true,httpDownloadBytes:receipt.bytes,zipEntries:entries.length,zip64:true,reader:'yauzl (restore)',peakRssMiB:Math.round(process.resourceUsage().maxRSS/1024)}));
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    // Only the unique temporary fixture created by this script.
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, {recursive:true,force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
