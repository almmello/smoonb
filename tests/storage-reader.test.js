const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Readable} = require('node:stream');
const {buffer} = require('node:stream/consumers');
const {rewrite, storagePlan, walk} = require('../src/commands/restore/storage-reader');
const {remapServiceUrls} = require('../src/commands/restore/dump');
const Zip = require('adm-zip');

test('URL rewriting is independent of chunk boundaries and preserves non-UTF8 bytes',async()=>{
  const data=Buffer.concat([Buffer.from([255,0,129]),Buffer.from('https://source.supabase.co/a α xsource.supabase.co source.supabase.cox source.supabase.co:80 source.supabase.co')]);
  const expected=Buffer.from(remapServiceUrls(data.toString('latin1'),'source','destination'),'latin1');
  for(let n=1;n<=data.length;n++){
    const parts=[];
    for(let i=0;i<data.length;i+=n) parts.push(data.subarray(i,i+n));
    assert.deepEqual(await buffer(Readable.from(parts).pipe(rewrite('source','destination'))),expected);
  }
});

test('restore preflight rejects duplicate aliases, wrong path, wrong size, CRC and truncation',async t=>{
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'restore-zip-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'backup-manifest.json'),'{"project_id":"source"}');
  const dump=path.join(root,'fixture.sql');
  fs.writeFileSync(dump,'COPY storage.buckets (id, name) FROM stdin;\nb\tb\n\\.\nCOPY storage.objects (bucket_id, name, metadata) FROM stdin;\nb\tfile\t{"size":3}\n\\.\n');
  const file=path.join(root,'source.storage.zip');
  const make=(names,bytes='abc')=>{
    const zip=new Zip();
    for(const n of names)zip.addFile(n,Buffer.from(bytes));
    return zip.toBuffer();
  };
  const inspect=bytes=>{fs.writeFileSync(file,bytes);return storagePlan(root,dump);};
  const good=make(['source/b/file']);
  const plan=await inspect(good);
  assert.equal(plan.objects.length,1);
  await walk(plan,async(o,read)=>assert.equal((await read()).size,3));
  await assert.rejects(inspect(make(['b/file','source/b/file'])));
  await assert.rejects(inspect(make(['b/else'])));
  await assert.rejects(inspect(make(['b/file'],'abcd')));
  await assert.rejects(inspect(good.subarray(0,-1)));
  const crc=Buffer.from(good);
  crc[crc.indexOf(Buffer.from('504b0102','hex'))+16]^=1;
  await assert.rejects(inspect(crc),/integrity/);
  const unsafe=Buffer.from(good.toString('latin1').replaceAll('source/b/file','source/../bad'),'latin1');
  await assert.rejects(inspect(unsafe));
});
