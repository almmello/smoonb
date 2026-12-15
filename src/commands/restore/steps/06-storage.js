const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { createHash } = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { readDump, records, textArray, remapServiceUrls } = require('../dump');
const { runSql, literal } = require('../pg');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encodePath = (value) =>
  value.split('/').map(encodeURIComponent).join('/');

function storagePlan(backupPath, backupFilePath) {
  const dump = readDump(backupFilePath);
  const buckets = records(
    dump.tables.find((t) => t.schema === 'storage' && t.name === 'buckets'),
  );
  const objects = records(
    dump.tables.find((t) => t.schema === 'storage' && t.name === 'objects'),
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(backupPath, 'backup-manifest.json'), 'utf8'),
  );
  const files = fs
    .readdirSync(backupPath)
    .filter((f) => f.endsWith('.storage.zip'));
  if (files.length > 1 || (objects.length && files.length !== 1))
    throw new Error('Storage archive missing or ambiguous');
  const entries = new Map();
  if (files.length)
    for (const e of new AdmZip(path.join(backupPath, files[0])).getEntries()) {
      if (e.isDirectory) continue;
      let name = e.entryName;
      if (name.startsWith(manifest.project_id + '/'))
        name = name.slice(manifest.project_id.length + 1);
      if (
        name.includes('\\') ||
        name.split('/').some((p) => ['.', '..', ''].includes(p)) ||
        entries.has(name)
      )
        throw new Error('Unsafe or duplicate Storage archive path');
      entries.set(name, e);
    }
  if (
    entries.size !== objects.length ||
    objects.some((o) => !entries.has(`${o.bucket_id}/${o.name}`))
  )
    throw new Error('Storage archive does not match database inventory');
  const ids = new Set(buckets.map(b=>b.id));
  if (ids.size!==buckets.length || buckets.some(b=>!b.id || b.id!==b.name || /[/\\]/.test(b.id) || ['.','..'].includes(b.id)) ||
      new Set(objects.map(o=>o.bucket_id+'/'+o.name)).size!==objects.length ||
      objects.some(o=>!ids.has(o.bucket_id))) throw Error('Invalid Storage inventory');
  return { buckets, objects, entries, sourceProjectId: manifest.project_id };
}

const { RestoreError } = require('../diagnostic');
const keyOf = o => o.bucket_id + '/' + o.name;
const bucketReceipt = b => hash(JSON.stringify([b.id,b.created_at,b.public,b.file_size_limit,b.allowed_mime_types]));
function bucketMatches(a,b) {
  return a && a.id===b.id && a.public===(b.public==='t') &&
    Number(a.file_size_limit||0)===Number(b.file_size_limit||0) &&
    JSON.stringify(a.allowed_mime_types||null)===JSON.stringify(textArray(b.allowed_mime_types));
}

function content(plan,o,targetProject,remapUrls) {
  let changedData = false;
  const metadata = JSON.parse(o.metadata || '{}');
  let bytes = plan.entries.get(`${o.bucket_id}/${o.name}`).getData();
  const textual =
    /^(text\/|application\/(json|javascript|xml))/.test(
      metadata.mimetype || '',
    ) || /\.(html?|css|js|json|txt|md|svg|xml)$/i.test(o.name);
  if (remapUrls && textual) {
    const changed = Buffer.from(
      remapServiceUrls(
        bytes.toString('utf8'),
        plan.sourceProjectId,
        targetProject.targetProjectId,
      ),
    );
    if (!bytes.equals(changed)) {
      bytes = changed;
      changedData = true;
    }
  }

  return {bytes,changedData,mimetype:metadata.mimetype||'application/octet-stream',
    cacheControl:metadata.cacheControl||'max-age=3600'};
}

async function transfer(target,o,file,upload,overwrite=false) {
  const headers = {Authorization:'Bearer '+target.targetServiceKey,apikey:target.targetServiceKey};
  const url = target.targetUrl+'/storage/v1/object/'+(upload?'':'authenticated/')+encodePath(keyOf(o));
  const options = {headers,signal:AbortSignal.timeout(180000),redirect:'error'};
  if (upload) {
    Object.assign(headers,{'x-upsert':String(overwrite),'content-type':file.mimetype,'cache-control':file.cacheControl});
    Object.assign(options,{method:'POST',body:file.bytes});
  }
  const response = await fetch(url,options);
  if (!response.ok) throw new RestoreError(upload?'STORAGE_UPLOAD_FAILED':'STORAGE_READ_FAILED');
  if (upload) {
    const data = await response.json();
    const id = data.Id || data.id;
    if (!id || typeof id!=='string') throw new RestoreError('STORAGE_RECEIPT_MISSING');
    return id;
  }
  if (hash(Buffer.from(await response.arrayBuffer()))!==hash(file.bytes))
    throw new RestoreError('STORAGE_CONTENT_MISMATCH');
}

// Reconcile both catalogs. A matching name alone is never evidence of a prior upload.
async function verifyReceipts(plan,target,journal,buckets,postgresMajor,remapUrls) {
  const conflict = () => { throw new RestoreError('STORAGE_CHANGED'); };
  if (buckets.length!==journal.buckets.size) conflict();
  for (const b of buckets)
    if (journal.buckets.get(hash(b.id))!==bucketReceipt(b) || !bucketMatches(b,plan.buckets.find(x=>x.id===b.id))) conflict();
  const rows = await runSql(target.targetDatabaseUrl,
    "BEGIN READ ONLY; SELECT json_build_array(bucket_id,name,id,owner_id,user_metadata,metadata->>'mimetype',metadata->>'cacheControl',metadata->>'size') FROM storage.objects; COMMIT;",
    {postgresMajor,timeout:180000});
  const objects = new Map(plan.objects.map(o=>[keyOf(o),o]));
  const list = rows ? rows.split('\n').map(s=>JSON.parse(s)) : [];
  if (list.length!==journal.objects.size) conflict();
  for (const [bucket,name,id,owner,meta,mime,cache,size] of list) {
    const key = bucket+'/'+name;
    const o = objects.get(key);
    const receipt = journal.objects.get(hash(key));
    if (!o || !receipt || !journal.buckets.has(hash(bucket))) conflict();
    const file = content(plan,o,target,remapUrls);
    if (journal.done.storage) {
      if (id!==o.id || owner!==o.owner_id || mime!==file.mimetype || cache!==file.cacheControl ||
          Number(size)!==file.bytes.length || !require('node:util').isDeepStrictEqual(meta,JSON.parse(o.user_metadata||'null'))) conflict();
    } else if (id!==receipt || owner!=null) conflict();
    await transfer(target,o,file,false);
  }
}

// Keep the existing owner/identity migration isolated from creation and upload.
// Never synthesize a Storage row or modify the service's version, size or ETag.
function reconcile(o,id,file) {
  const fields = ['id','owner','owner_id','created_at','user_metadata'].filter(k=>Object.hasOwn(o,k));
  const value = k => o[k]===null?'NULL':literal(o[k]);
  const assignments = fields.map(k=>k+'='+value(k)).join(',');
  const expected = fields.map(k=>k+' IS NOT DISTINCT FROM '+value(k)).join(' AND ');
  const where = 'bucket_id='+literal(o.bucket_id)+' AND name='+literal(o.name);
  const meta = literal(JSON.stringify({mimetype:file.mimetype,cacheControl:file.cacheControl,size:file.bytes.length}));
  return `DO $verify$ BEGIN
    UPDATE storage.objects SET ${assignments} WHERE ${where} AND id=${literal(id)} AND owner_id IS NULL;
    IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM storage.objects WHERE ${where} AND ${expected} AND metadata @> ${meta}::jsonb)
      THEN RAISE EXCEPTION USING ERRCODE='SM002',MESSAGE='Storage metadata verification failed'; END IF;
  END $verify$;`;
}

module.exports = async ({
  backupPath,backupFilePath,targetProject,remapUrls=true,requireEmptyTarget=false,postgresMajor=17,journal,
}) => {
  const plan = storagePlan(backupPath,backupFilePath);
  const client = createClient(targetProject.targetUrl,targetProject.targetServiceKey,
    {auth:{persistSession:false,autoRefreshToken:false}});
  async function list() {
    const {data,error} = await client.storage.listBuckets();
    if (error || !Array.isArray(data)) throw new RestoreError('BUCKET_LIST_FAILED');
    return data;
  }
  const existing = await list();
  if (journal?.resuming) await verifyReceipts(plan,targetProject,journal,existing,postgresMajor,remapUrls);
  else if (requireEmptyTarget && existing.length) throw new RestoreError('DESTINATION_BUCKETS_EXIST');
  for (const b of plan.buckets) {
    if (journal?.buckets.has(hash(b.id))) continue;
    const options = {public:b.public==='t',fileSizeLimit:b.file_size_limit==null?null:Number(b.file_size_limit),
      allowedMimeTypes:textArray(b.allowed_mime_types)};
    const result = await (existing.some(x=>x.id===b.id)
      ? client.storage.updateBucket(b.id,options) : client.storage.createBucket(b.id,options));
    if (result.error) throw new RestoreError('BUCKET_WRITE_FAILED');
    if (journal) {
      const actual = (await list()).find(x=>x.id===b.id);
      if (!bucketMatches(actual,b) || !actual.created_at) throw new RestoreError('BUCKET_MISMATCH');
      journal.append({type:'bucket',key:hash(b.id),receipt:bucketReceipt(actual)});
    }
  }
  const sql = [];
  let completed=0, transformed=0;
  for (const o of plan.objects) {
    const file=content(plan,o,targetProject,remapUrls);
    if (file.changedData) transformed++;
    const key=hash(keyOf(o));
    let id=journal?.objects.get(key);
    if (!id) {
      id=await transfer(targetProject,o,file,true,!requireEmptyTarget);
      journal?.append({type:'object',key,receipt:id});
    }
    await transfer(targetProject,o,file,false);
    sql.push(reconcile(o,id,file));
    completed++;
    if (completed%50===0 || completed===plan.objects.length)
      console.log(`Storage: ${completed}/${plan.objects.length} files uploaded and verified.`);
  }
  const actual = await list();
  if ((requireEmptyTarget && actual.length!==plan.buckets.length) ||
      plan.buckets.some(b=>!actual.some(a=>bucketMatches(a,b)))) throw new RestoreError('BUCKET_MISMATCH');
  if (requireEmptyTarget) sql.push(`DO $count$ BEGIN IF (SELECT count(*) FROM storage.objects)<>${completed}
    OR (SELECT count(*) FROM storage.buckets)<>${actual.length} THEN RAISE EXCEPTION USING ERRCODE='SM002'; END IF; END $count$;`);
  if (sql.length) await runSql(targetProject.targetDatabaseUrl,'BEGIN;\n'+sql.join('\n')+'\nCOMMIT;',{postgresMajor});
  return {success:true,verified:true,buckets_count:plan.buckets.length,files_restored:true,total_files:completed,
    remapped_files:transformed,verification:'SHA-256 of every downloaded object and restored metadata'};
};
module.exports.storagePlan=storagePlan;
module.exports.verifyReceipts=verifyReceipts;
