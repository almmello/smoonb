const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { gzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const AdmZip = require('adm-zip');
const h = require('../src/commands/backup/storage-export');
const backup = require('../src/commands/backup/steps/07-storage');
const immediate = { sleep: async () => {} };
const object = name => ({ name, id: name, updated_at: '2026-01-01T00:00:00Z', metadata: { size: 3 } });
const scan = objects => ({ files: new Map(objects.map(o => [o.name, o])), errors: [] });
function mockClient(operation) { return { storage: { from: () => ({ list: operation }) } }; }
function treeClient(names, cap = Infinity) {
  const tree = new Map();
  for (const name of names) {
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i++) {
      const folder = parts.slice(0, i).join('/');
      if (!tree.has(folder)) tree.set(folder, new Map());
      const directory = i < parts.length - 1;
      tree.get(folder).set(`${directory}:${parts[i]}`, { name: parts[i], id: directory ? null : name });
    }
  }
  const sorted = new Map([...tree].map(([folder, entries]) => [folder, [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))]));
  const calls = [];
  return { calls, client: mockClient(async (folder, { limit, offset, sortBy }) => {
    calls.push({ folder, offset }); assert.deepEqual(sortBy, { column: 'name', order: 'asc' });
    return { data: (sorted.get(folder) || []).slice(offset, offset + Math.min(limit, cap)), error: null };
  }) };
}
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'smoonb-storage-test-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return dir;
}
for (const count of [0, 1000, 2000, 2001, 50001]) test(`lists every path without a total cap (${count} flat files)`, async () => {
  const names = Array.from({ length: count }, (_, i) => `file-${String(i).padStart(6, '0')}`);
  const { client, calls } = treeClient(names);
  const result = await h.listObjects(client, 'fixture');
  assert.deepEqual(result.errors, []); assert.equal(result.files.size, count);
  assert.deepEqual(new Set(result.files.keys()), new Set(names));
  assert.equal(calls.at(-1).offset, count); // exact multiples still check the next page
});
test('paginates over 1000 folders and nested pages, including file/folder name collisions', async () => {
  const names = Array.from({ length: 2672 }, (_, i) => `operacao/${String(i).padStart(5, '0')}/file`);
  names.push('operacao', ...Array.from({ length: 1001 }, (_, i) => `other/${i}`));
  const { client } = treeClient(names);
  const result = await h.listObjects(client, 'fixture');
  assert.deepEqual(result.errors, []); assert.deepEqual(new Set(result.files.keys()), new Set(names));
});
test('continues until empty even when the server returns smaller pages', async () => {
  const { client } = treeClient(Array.from({length: 2500}, (_, i) => `file${i}`), 113);
  assert.equal((await h.listObjects(client, 'fixture')).files.size, 2500);
});
test('retries returned HTTP and network errors, not only rejected promises', async () => {
  let calls = 0;
  const client = mockClient(async () => {
    calls++;
    if (calls === 1) return { error: { statusCode: '429', message: 'secret' } };
    if (calls === 2) return { error: { name: 'StorageUnknownError', message: 'secret' } };
    return { data: [], error: null };
  });
  const result = await h.listObjects(client, 'fixture', { retryOptions: immediate });
  assert.equal(calls, 3); assert.deepEqual(result.errors, []);
});
test('later page failure preserves previous files and continues known subfolders', async () => {
  let failures = 0;
  const client = mockClient(async (folder, { offset }) => {
    if (folder === 'sub') return { data: offset ? [] : [{ name: 'nested', id: 'nested' }] };
    if (!offset) return { data: [{ name: 'first', id: 'first' }, { name: 'sub', id: null }] };
    failures++; return { error: { status: 503, message: 'Bearer secret https://user:password@host' } };
  });
  const result = await h.listObjects(client, 'fixture', { retryOptions: immediate });
  assert.equal(failures, 4); assert.equal(result.files.size, 2);
  assert.deepEqual(result.errors, [{ folder: '', offset: 2, code: 'http_error', status: 503 }]);
  assert.ok(!JSON.stringify(result.errors).includes('secret'));
});
test('permission failures are immediate; repeated pages cannot loop indefinitely', async () => {
  let calls = 0;
  const denied = await h.listObjects(mockClient(async () => { calls++; return { error: { status: 403 } }; }), 'fixture', { retryOptions: immediate });
  assert.equal(calls, 1); assert.equal(denied.errors[0].status, 403);
  const repeated = await h.listObjects(mockClient(async () => ({ data: [{ name: 'same', id: 'id' }] })), 'fixture');
  assert.equal(repeated.errors[0].code, 'listing_changed');
});
test('stalled requests abort and terminate after bounded retries', async () => {
  let aborted = 0;
  const client = mockClient((_folder, _options, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => { aborted++; reject(Error('secret')); })));
  const result = await h.listObjects(client, 'fixture', { timeoutMs: 2, retryOptions: immediate });
  assert.equal(aborted, 4); assert.equal(result.errors[0].code, 'request_timeout');
});
test('equal counts with different paths fail; mutation indicators are explicit', () => {
  const a = object('a'), b = object('b');
  let report = h.reconcile([a], scan([b]), scan([b]), new Map([['b', {}]]), []);
  assert.equal(report.success, false); assert.deepEqual(report.missing, ['a']); assert.deepEqual(report.unexpected, ['b']);
  const changed = { ...a, updated_at: '2026-01-02T00:00:00Z' };
  report = h.reconcile([a], scan([changed]), scan([a]), new Map([['a', {}]]), []);
  assert.deepEqual(report.changedSinceInventory, ['a']); assert.deepEqual(report.changedDuringExport, ['a']);
});
test('streamed database inventory handles gzip, escapes, unrelated tables and truncation', async t => {
  const dir = await fixture(t);
  const sql = 'COPY public.unrelated (id) FROM stdin;\nprivate-data\n\\.\nCOPY storage.buckets (id, name) FROM stdin;\nbucket\tbucket\n\\.\nCOPY storage.objects (id, bucket_id, name, metadata) FROM stdin;\nid\tbucket\tnested/file\\tname\t{"size":3}\n\\.\n';
  const file = path.join(dir, 'test.backup.gz');
  await fs.writeFile(file, gzipSync(sql));
  const inventory = await h.readInventory(file);
  assert.equal(inventory.buckets.length, 1); assert.equal(inventory.objects[0].name, 'nested/file\tname');
  assert.equal(inventory.objects[0].metadata.size, 3);
  await fs.writeFile(file, gzipSync(sql.slice(0, -3)));
  await assert.rejects(h.readInventory(file));
});
test('streamed download retries 503, hashes bytes, and uses opaque Windows-safe staging', async t => {
  const dir = await fixture(t);
  const destination = h.stagePath(dir, 'fixture', 'path/CON:File.txt');
  assert.notEqual(destination, h.stagePath(dir, 'fixture', 'path/con:file.txt'));
  let attempts = 0;
  const result = await h.downloadObject({ url: 'https://fixture.invalid', key: 'fake-secret', bucket: 'fixture', name: 'path/CON:File.txt', destination, retryOptions: immediate, fetchImpl: async () => {
    attempts++; return attempts === 1 ? new Response('busy', {status:503}) : new Response('abc');
  } });
  assert.equal(attempts, 2); assert.equal(result.bytes, 3);
  assert.equal(result.sha256, createHash('sha256').update('abc').digest('hex'));
  assert.equal(await fs.readFile(destination, 'utf8'), 'abc');
  assert.equal((await fs.readdir(dir)).length, 1);
});
test('download 404 does not retry or leave a successful file', async t => {
  const dir = await fixture(t); let attempts = 0;
  await assert.rejects(h.downloadObject({ url:'https://fixture.invalid', key:'fake', bucket:'b', name:'a', destination:path.join(dir,'a'), retryOptions:immediate, fetchImpl:async()=>{ attempts++; return new Response('secret',{status:404}); } }), e => e.status === 404);
  assert.equal(attempts, 1); assert.deepEqual(await fs.readdir(dir), []);
});
test('an interrupted response retries from scratch without duplicating partial bytes', async t => {
  const dir = await fixture(t); const destination = path.join(dir, 'file'); let attempts = 0;
  const result = await h.downloadObject({url:'https://fixture.invalid',key:'fixture',bucket:'b',name:'file',destination,retryOptions:immediate,fetchImpl:async()=>{
    if (++attempts > 1) return new Response('complete');
    let first = true;
    return new Response(new global.ReadableStream({pull(controller){if(first){first=false;controller.enqueue(Buffer.from('partial'));}else controller.error(new TypeError('private network detail'));}}));
  }});
  assert.equal(attempts,2); assert.equal(result.bytes,8); assert.equal(await fs.readFile(destination,'utf8'),'complete');
  assert.deepEqual(await fs.readdir(dir),['file']);
});
test('stalled download bodies abort, exhaust retries and remove partial files', async t => {
  const dir = await fixture(t); let attempts=0;
  await assert.rejects(h.downloadObject({url:'https://fixture.invalid',key:'fixture',bucket:'b',name:'file',destination:path.join(dir,'file'),idleMs:5,retryOptions:immediate,fetchImpl:async()=>{attempts++;return new Response(new global.ReadableStream({start(controller){controller.enqueue(Buffer.from('partial'));}}));}}), /request_timeout/);
  assert.equal(attempts,4); assert.deepEqual(await fs.readdir(dir),[]);
});
test('ZIP streams preserve names, bytes and empty objects for the existing restore reader', async t => {
  const dir = await fixture(t); const file = path.join(dir, 'opaque'); const zip = path.join(dir, 'fixture.zip');
  const empty = path.join(dir, 'empty'); await fs.writeFile(empty, '');
  await fs.writeFile(file, 'abc');
  await h.writeArchive(zip, [{name:'project/bucket/á/file',file,bytes:3}, {name:'project/bucket/empty',file:empty,bytes:0}]);
  const archive = new AdmZip(zip); const entry = archive.getEntry('project/bucket/á/file');
  assert.equal(entry.entryName, 'project/bucket/á/file'); assert.equal(entry.getData().toString(), 'abc');
  assert.equal(archive.getEntry('project/bucket/empty').getData().length, 0);
});
test('ZIP source failure keeps already downloaded files and never publishes a final archive', async t => {
  const dir = await fixture(t); const file = path.join(dir, 'keep'); const zip = path.join(dir, 'fixture.zip');
  await fs.writeFile(file, 'abc');
  await assert.rejects(h.writeArchive(zip, [{name:'p/b/keep',file,bytes:4}]), /archive_failed/);
  assert.equal(await fs.readFile(file, 'utf8'), 'abc'); await assert.rejects(fs.access(zip));
});
test('Storage step preserves partial downloads, reports path failures, and never offers cleanup on failure', async t => {
  const dir = await fixture(t); await fs.writeFile(path.join(dir, 'fixture.backup'), 'fixture');
  t.mock.method(console, 'log', () => {}); t.mock.method(process.stdout, 'write', () => true);
  const objects = ['a','b'].map(name => ({ ...object(name), bucket_id:'bucket' }));
  const result = await backup({projectId:'project',backupDir:dir,supabaseUrl:'https://fixture.invalid',supabaseServiceKey:'secret',accessToken:'secret'}, {
    readInventory:async()=>({objects,buckets:[{id:'bucket'}]}), fetch:async()=>new Response(JSON.stringify([{id:'bucket'}])), client:{}, listObjects:async()=>scan(objects),
    downloadObject:async({name,destination})=>{ if(name==='b') throw h.fault('http_error',404); await fs.writeFile(destination,'abc');return {bytes:3,sha256:createHash('sha256').update('abc').digest('hex')}; },
    confirm:async()=>assert.fail('incomplete exports must keep staging'),
  });
  assert.equal(result.success,false); assert.equal(result.totalFiles,1);
  assert.equal(result.buckets[0].missingFiles,1); assert.equal(result.buckets[0].downloadFailures,1);
  assert.equal(new AdmZip(path.join(dir,result.zipFile)).getEntries().length,1);
  const report=JSON.parse(await fs.readFile(path.join(dir,result.verification),'utf8'));
  assert.deepEqual(report.buckets[0].missing,['b']); assert.equal(report.buckets[0].downloadErrors[0].status,404);
  assert.ok(!JSON.stringify(result).includes('secret')); assert.ok(!JSON.stringify(report).includes('secret'));
  assert.equal((await fs.readdir(path.join(dir,'storage_temp'))).length,1);
});

test('successful Storage step creates an archive with the exact inventory paths and reports counts', async t => {
  const dir = await fixture(t); await fs.writeFile(path.join(dir, 'fixture.backup'), 'fixture');
  t.mock.method(console, 'log', () => {}); t.mock.method(process.stdout, 'write', () => true);
  const objects = ['a','b'].map(name => ({ ...object(name), bucket_id:'bucket' }));
  const result = await backup({projectId:'project',backupDir:dir,supabaseUrl:'https://fixture.invalid',supabaseServiceKey:'secret',accessToken:'secret'}, {
    readInventory:async()=>({objects,buckets:[{id:'bucket'}]}), fetch:async()=>new Response(JSON.stringify([{id:'bucket'}])), client:{}, listObjects:async()=>scan(objects),
    downloadObject:async({destination})=>{ await fs.writeFile(destination,'abc');return {bytes:3,sha256:createHash('sha256').update('abc').digest('hex')}; }, confirm:async()=>false,
  });
  assert.equal(result.success,true); assert.equal(result.totalFiles,2); assert.equal(result.buckets[0].missingFiles,0);
  assert.deepEqual(new Set(new AdmZip(path.join(dir,result.zipFile)).getEntries().map(e=>e.entryName)),new Set(['project/bucket/a','project/bucket/b']));
  const summary = require('../src/commands/backup/outcome').componentSummary({storage:result})[0];
  assert.match(summary,/esperados 2, encontrados 2, baixados 2, faltantes 0/);
});

test('path traversal is rejected before any network or disk write', async t => {
  const dir = await fixture(t);
  await assert.rejects(h.downloadObject({url:'https://fixture.invalid',bucket:'b',name:'../escape',destination:path.join(dir,'bad'),fetchImpl:()=>assert.fail()}), /unsafe_path/);
  const result = await h.listObjects(mockClient(async()=>({data:[{name:'../escape',id:'bad'}]})),'fixture');
  assert.equal(result.errors[0].code,'invalid_response'); assert.deepEqual(await fs.readdir(dir),[]);
});

test('empty buckets succeed; missing buckets fail without being silently dropped', async t => {
  const dir = await fixture(t); await fs.writeFile(path.join(dir,'fixture.backup'),'fixture');
  t.mock.method(console,'log',()=>{}); t.mock.method(process.stdout,'write',()=>true);
  const config={projectId:'project',backupDir:dir,supabaseUrl:'https://fixture.invalid',supabaseServiceKey:'fixture'};
  const deps={readInventory:async()=>({objects:[],buckets:[{id:'empty'}]}),fetch:async()=>new Response('[{"id":"empty"}]'),client:{},listObjects:async()=>scan([]),confirm:async()=>false};
  assert.equal((await backup(config,deps)).success,true);
  const other = await fixture(t); await fs.writeFile(path.join(other,'fixture.backup'),'fixture');
  const result=await backup({...config,backupDir:other},{...deps,fetch:async()=>new Response('[]')});
  assert.equal(result.success,false); assert.deepEqual(result.bucketDifferences.missing,['empty']);
});
