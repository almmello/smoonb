const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { storagePlan, walk, keyOf } = require('../storage-reader');
const { retry, request, httpFault } = require('../../backup/storage-export');
const { createHash } = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { textArray } = require('../dump');
const { runSql, literal } = require('../pg');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encodePath = (value) =>
  value.split('/').map(encodeURIComponent).join('/');

const { RestoreError } = require('../diagnostic');
const bucketReceipt = b => hash(JSON.stringify([b.id,b.created_at,b.public,b.file_size_limit,b.allowed_mime_types]));
function bucketMatches(a,b) {
  return a && a.id===b.id && a.public===(b.public==='t') &&
    Number(a.file_size_limit||0)===Number(b.file_size_limit||0) &&
    JSON.stringify(a.allowed_mime_types||null)===JSON.stringify(textArray(b.allowed_mime_types));
}


async function visit(plan,target,remap,include,task) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(),'smoonb-object-'));
  try {
    await walk(plan, async (o,read,opts) => {
      if (!include(o)) return false;
      const local = path.join(dir,randomUUID());
      try {
        const file = await read(local,plan.sourceProjectId,remap && target.targetProjectId);
        await task(o,file,opts);
        return {bytes:file.size};
      } finally { await fs.promises.rm(local,{force:true}); }
    });
  } finally { await fs.promises.rmdir(dir); }
}

async function transfer(target,o,file,upload,opts,overwrite=false) {
  const url = target.targetUrl+'/storage/v1/object/'+(upload?'':'authenticated/')+encodePath(keyOf(o));
  return retry(()=>request(async signal=>{
    const headers = {Authorization:'Bearer '+target.targetServiceKey,apikey:target.targetServiceKey};
    const options = {headers,signal,redirect:'error'};
    if (upload) {
      Object.assign(headers,{'x-upsert':String(overwrite),'content-type':file.mimetype,
        'cache-control':file.cacheControl,'content-length':String(file.size)});
      Object.assign(options,{method:'POST',duplex:'half',body:file.size?fs.createReadStream(file.filename):Buffer.alloc(0)});
    }
    try {
      const response = await fetch(url,options);
      if (!response.ok || response.status===206) {
        await response.body?.cancel();
        throw httpFault(response.status,response.headers);
      }
      if (upload) {
        const data = await response.json();
        const id = data.Id || data.id;
        if (!id || typeof id!=='string') throw new RestoreError('STORAGE_RECEIPT_MISSING');
        return id;
      }
      const digest = createHash('sha256');
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size>file.size) throw new RestoreError('STORAGE_CONTENT_MISMATCH');
        digest.update(chunk);
      }
      if (size!==file.size || digest.digest('hex')!==file.digest)
        throw new RestoreError('STORAGE_CONTENT_MISMATCH');
    } finally { options.body?.destroy?.(); }
  },180000),opts).catch(error=>{
    if (error instanceof RestoreError) throw error;
    throw new RestoreError(upload?'STORAGE_UPLOAD_FAILED':'STORAGE_READ_FAILED');
  });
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
  const list = new Map();
  for (const line of rows ? rows.split('\n') : []) {
    const [bucket,name,...metadata] = JSON.parse(line);
    const key = bucket+'/'+name;
    if (list.has(key) || !journal.buckets.has(hash(bucket)) || !journal.objects.has(hash(key))) conflict();
    list.set(key,metadata);
  }
  if (list.size!==journal.objects.size) conflict();
  await visit(plan,target,remapUrls,o=>list.has(keyOf(o)),async (o,file,opts)=>{
    const key=keyOf(o);
    const [id,owner,meta,mime,cache,size] = list.get(key);
    const receipt=journal.objects.get(hash(key));
    if (journal.done.storage) {
      if (id!==o.id || owner!==o.owner_id || mime!==file.mimetype || cache!==file.cacheControl ||
          Number(size)!==file.size || !require('node:util').isDeepStrictEqual(meta,JSON.parse(o.user_metadata||'null'))) conflict();
    } else if (id!==receipt || owner!=null) conflict();
    await transfer(target,o,file,false,opts);
    list.delete(key);
  });
  if (list.size) conflict();
}

// Keep the existing owner/identity migration isolated from creation and upload.
// Never synthesize a Storage row or modify the service's version, size or ETag.
function reconcile(o,id,file) {
  const fields = ['id','owner','owner_id','created_at','user_metadata'].filter(k=>Object.hasOwn(o,k));
  const value = k => o[k]===null?'NULL':literal(o[k]);
  const assignments = fields.map(k=>k+'='+value(k)).join(',');
  const expected = fields.map(k=>k+' IS NOT DISTINCT FROM '+value(k)).join(' AND ');
  const where = 'bucket_id='+literal(o.bucket_id)+' AND name='+literal(o.name);
  const meta = literal(JSON.stringify({mimetype:file.mimetype,cacheControl:file.cacheControl,size:file.size}));
  return `DO $verify$ BEGIN
    UPDATE storage.objects SET ${assignments} WHERE ${where} AND id=${literal(id)} AND owner_id IS NULL;
    IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM storage.objects WHERE ${where} AND ${expected} AND metadata @> ${meta}::jsonb)
      THEN RAISE EXCEPTION USING ERRCODE='SM002',MESSAGE='Storage metadata verification failed'; END IF;
  END $verify$;`;
}

module.exports = async ({
  backupPath,backupFilePath,targetProject,remapUrls=true,requireEmptyTarget=false,postgresMajor=17,journal,
}) => {
  const plan = await storagePlan(backupPath,backupFilePath);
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
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smoonb-catalog-'));
  const sql=path.join(dir,'reconcile.sql');
  let completed=0, transformed=0;
  try {
    fs.writeFileSync(sql,'BEGIN;\n',{flag:'wx',mode:0o600});
    await visit(plan,targetProject,remapUrls,()=>true,async (o,file,opts)=>{
      if (file.changedData) transformed++;
      const key=hash(keyOf(o));
      let id=journal?.resuming && journal.objects.get(key);
      if (!id) {
        id=await transfer(targetProject,o,file,true,opts,!requireEmptyTarget);
        journal?.append({type:'object',key,receipt:id});
        await transfer(targetProject,o,file,false,opts);
      }
      fs.appendFileSync(sql,reconcile(o,id,file)+'\n');
      completed++;
      if (completed%100===0 || completed===plan.objects.length)
        console.log(`Storage: ${completed}/${plan.objects.length} files verified.`);
    });
    const actual = await list();
    if ((requireEmptyTarget && actual.length!==plan.buckets.length) ||
        plan.buckets.some(b=>!actual.some(a=>bucketMatches(a,b)))) throw new RestoreError('BUCKET_MISMATCH');
    if (requireEmptyTarget) fs.appendFileSync(sql,`DO $count$ BEGIN IF (SELECT count(*) FROM storage.objects)<>${completed}
      OR (SELECT count(*) FROM storage.buckets)<>${actual.length} THEN RAISE EXCEPTION USING ERRCODE='SM002'; END IF; END $count$;`);
    fs.appendFileSync(sql,'\nCOMMIT;\n');
    if (completed || requireEmptyTarget) await runSql(targetProject.targetDatabaseUrl,fs.createReadStream(sql),{postgresMajor});
  } finally {
    fs.rmSync(sql,{force:true});
    fs.rmdirSync(dir);
  }
  return {success:true,verified:true,buckets_count:plan.buckets.length,files_restored:true,total_files:completed,
    remapped_files:transformed,verification:'SHA-256 of every downloaded object and restored metadata'};
};
module.exports.storagePlan=storagePlan;
module.exports.verifyReceipts=verifyReceipts;
