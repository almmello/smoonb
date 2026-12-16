const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const pg = require('../src/commands/restore/pg');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('Storage recovery requires a signed receipt, the same bucket and upload IDs, and matching bytes',async t=>{
  const bucket = {id:'photos',created_at:'date',public:false,file_size_limit:null,allowed_mime_types:null};
  const object = {bucket_id:'photos',name:'file',id:'restored',owner_id:'owner',metadata:'{}',user_metadata:'{}'};
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'receipt-'));
  t.after(()=>require('node:fs').rmSync(dir,{recursive:true,force:true}));
  const archive = dir+'/objects.zip';
  const zip = new (require('adm-zip'))();
  zip.addFile('photos/file',Buffer.from('abc'));
  zip.writeZip(archive);
  const plan = {
    buckets:[{...bucket,public:'f'}],objects:[object],
    archive,sourceProjectId:'src',
  };
  const journal = {
    buckets:new Map([[sha('photos'),sha(JSON.stringify(['photos','date',false,null,null]))]]),
    objects:new Map([[sha('photos/file'),'issued']]),done:{},
  };
  const target = {targetUrl:'https://example.invalid',targetServiceKey:'fake'};
  let rows = [['photos','file','issued',null]];
  let content = 'abc';
  const http=[];
  t.mock.method(pg,'runSql',async(_db,sql)=>{
    assert.match(sql,/^BEGIN READ ONLY/);
    return rows.map(r=>JSON.stringify(r)).join('\n');
  });
  t.mock.method(global,'fetch',async(url,opts)=>{
    assert.match(url,/authenticated\/photos\/file$/);
    assert.ok(!opts.method || opts.method==='GET');
    if (http.length) return new Response(content,{status:http.shift()});
    return new Response(content);
  });
  const {verifyReceipts} = require('../src/commands/restore/steps/06-storage');
  const check = (buckets=[bucket])=>verifyReceipts(plan,target,journal,buckets,17,false);
  await check();
  http.push(206);
  await assert.rejects(check(),/STORAGE_READ_FAILED/);
  http.push(403);
  await assert.rejects(check(),/STORAGE_READ_FAILED/);
  http.push(503,200);
  await check();
  assert.equal(http.length,0);
  await assert.rejects(check([]),/STORAGE_CHANGED/);
  await assert.rejects(check([{...bucket,created_at:'other'}]),/STORAGE_CHANGED/);
  await assert.rejects(check([bucket,{...bucket,id:'other'}]),/STORAGE_CHANGED/);
  rows.push(['photos','foreign','other',null]);
  await assert.rejects(check(),/STORAGE_CHANGED/);
  rows.pop();
  rows[0][2]='other';
  await assert.rejects(check(),/STORAGE_CHANGED/);
  rows[0][2]='issued';
  content='xyz';
  await assert.rejects(check(),/STORAGE_CONTENT_MISMATCH/);
  content='abc';
  journal.done.storage={verified:true};
  rows=[['photos','file','restored','owner',{},'application/octet-stream','max-age=3600','3']];
  await check();
  rows[0][3]='other-owner';
  await assert.rejects(check(),/STORAGE_CHANGED/);
});
