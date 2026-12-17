const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { backupOutcome } = require('../commands/backup/outcome');
const { Failure } = require('./config');

const steps = {
  database: ['database', require('../commands/backup/steps/02-database')],
  databaseSeparated: ['database_separated', require('../commands/backup/steps/03-database-separated')],
  databaseSettings: ['database_settings', require('../commands/backup/steps/04-database-settings')],
  auth: ['auth_settings', require('../commands/backup/steps/05-auth-settings')],
  realtime: ['realtime', require('../commands/backup/steps/06-realtime-settings')],
  storage: ['storage', require('../commands/backup/steps/07-storage')],
  customRoles: ['custom_roles', require('../commands/backup/steps/08-custom-roles')],
  edgeFunctions: ['edge_functions', require('../commands/backup/steps/09-edge-functions')],
  migrations: ['migrations', require('../commands/backup/steps/11-migrations')],
};
const filename = 'backup-manifest.json';
async function inventory(root, relative = '', entries = []) {
  for (const name of (await fs.readdir(path.join(root,relative))).sort()) {
    const key = relative ? relative + '/' + name : name;
    if (key === filename) continue;
    const full = path.join(root,key);
    const stat = await fs.lstat(full);
    if (stat.isDirectory()) await inventory(root,key,entries);
    else if (stat.isFile() && stat.nlink === 1) {
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(full)) hash.update(bytes);
      entries.push({path:key,bytes:stat.size,sha256:hash.digest('hex')});
    } else throw new Failure(5,'UNSAFE_ARCHIVE_ENTRY');
  }
  return entries;
}

function summary(name, result) {
  const entry = { success:result?.success === true };
  if (name === 'edgeFunctions') {
    entry.functions = (result?.functions || []).map(({slug,verify_jwt})=>({slug,verify_jwt}));
    entry.functions_count = entry.functions.length;
    if (result?.required_secrets) entry.required_secrets=result.required_secrets;
  }
  if (name === 'storage') {
    const counts = ['expectedFiles','foundFiles','downloadedFiles','missingFiles','unexpectedFiles','changedFiles','listingFailures','downloadFailures','verifiedFiles','transferMs','transferredBytes','retries'];
    entry.buckets = (result?.buckets || []).map(b=>({name:b.name,success:b.success,
      ...Object.fromEntries(counts.map(k=>[k,b[k] ?? 0]))}));
    for (const k of counts) entry[k] = entry.buckets.reduce((n,b)=>n+b[k],0);
    entry.archiveMs = result?.archiveMs ?? 0;
    entry.peakConcurrency = (result?.buckets || []).reduce((n,b)=>Math.max(n,b.peakConcurrency || 0),0);
    entry.totalFiles = entry.downloadedFiles;
    entry.zipFile = result?.zipFile;
  }
  if (name === 'databaseSeparated') {
    entry.failed_files = result?.failedFiles || [];
    entry.warnings = (result?.warnings || []).map(w=>({code:w.code,replicaRolePrologue:w.replicaRolePrologue}));
  }
  if (name === 'migrations') entry.file_count = result?.file_count;
  if (name === 'database' && result?.triggerDigest) {
    entry.triggerDigest = result.triggerDigest;
    entry.triggers = result.triggers;
  }
  if (result?.fileName) entry.fileName = result.fileName;
  return entry;
}

async function backup(plan, context, report, implementations = steps) {
  const id = 'backup-' + new Date().toISOString().replace(/[:.]/g,'-') + '-' + randomUUID();
  const backupDir = path.join(plan.directory,id);
  await fs.mkdir(plan.directory,{recursive:true,mode:0o700});
  await fs.mkdir(backupDir,{mode:0o700});
  report.backupId = id;
  const manifest = { format:1, project_id:context.projectId, postgres_major:context.postgresMajor,
    created_at:new Date().toISOString(), smoonb_version:report.version,
    status:'incomplete', success:false, components:{} };
  const save = async () => {
    const temporary = path.join(backupDir,filename+'.tmp');
    await fs.writeFile(temporary,JSON.stringify(manifest,null,2),{mode:0o600});
    await fs.rename(temporary,path.join(backupDir,filename));
  };
  await save();
  for (const [name,[key,step]] of Object.entries(implementations)) {
    if (!plan.components[name]) continue;
    let result;
    try {
      if (name === 'edgeFunctions') await fs.mkdir(path.join(backupDir,'edge-functions'));
      result = await step({...context,backupDir,nonInteractive:true});
    } catch { result = {success:false}; }
    const entry = summary(name,result);
    manifest.components[key] = entry;
    const {buckets,functions,required_secrets,...publicFields} = entry; // eslint-disable-line no-unused-vars
    report.components[name] = {...publicFields,status:entry.success?'success':'failed'};
    if (entry.warnings?.length) report.warnings.push(...entry.warnings.map(w=>w.code));
    await save();
  }
  const outcome = backupOutcome(manifest.components);
  if (outcome.success) manifest.files = await inventory(backupDir);
  Object.assign(manifest,outcome);
  await save();
  if (!outcome.success) throw new Failure(1,'INCOMPLETE_BACKUP',outcome.failed_components);
}

async function inspectArchive(plan,context) {
  const dir = path.join(plan.directory,plan.backupId);
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Failure(5,'INVALID_BACKUP_DIRECTORY');
    const file = path.join(dir,filename);
    if (!(await fs.lstat(file)).isFile()) throw new Failure(5,'INVALID_MANIFEST');
    const m = JSON.parse(await fs.readFile(file,'utf8'));
    if (m.status !== 'completed' || m.success !== true || m.failed_components?.length !== 0 ||
        Object.values(m.components).some(c=>c.success !== true)) throw new Failure(5,'INCOMPLETE_BACKUP');
    if (m.format !== 1 || !Array.isArray(m.files)) throw new Failure(5,'CHECKSUM_MANIFEST_REQUIRED');
    if (!/^[a-z0-9]{20}$/.test(m.project_id)) throw new Failure(5,'UNKNOWN_SOURCE');
    if (m.project_id === context.projectId) throw new Failure(6,'SAME_PROJECT');
    if (context.needsDb && m.postgres_major !== context.postgresMajor) throw new Failure(6,'POSTGRES_MAJOR_MISMATCH');
    if (!isDeepStrictEqual(m.files,await inventory(dir))) throw new Failure(5,'ARCHIVE_CHECKSUM_MISMATCH');
    const c = plan.components;
    const names = m.files.map(f=>f.path);
    const dumpFiles = names.filter(n=>/^db_cluster-[\d@-]+\.backup\.gz$/.test(n));
    for (const [name,enabled] of Object.entries(c)) {
      if (!enabled) continue;
      const key = steps[name === 'authSettings' ? 'auth' : name === 'realtimeSettings' ? 'realtime' : name][0];
      if (!m.components[key]?.success) throw new Failure(5,'COMPONENT_MISSING',[name]);
    }
    if ((c.database || c.storage) && dumpFiles.length !== 1) throw new Failure(5,'DATABASE_DUMP_REQUIRED');
    const selected = {path:dir,projectId:m.project_id,backupFile:dumpFiles[0] || '',manifest:m};
    const backupFilePath = path.join(dir,selected.backupFile);
    let disposition={pending:[],preserved:[]};
    if (c.database) {
      const {readDump,buildRestore} = require('../commands/restore/dump');
      disposition=buildRestore(readDump(backupFilePath),{managedData:plan.config.restore.managedData,sourceProjectId:m.project_id,targetProjectId:context.projectId,triggerDigest:m.components.database.triggerDigest,
        remapUrls:plan.config.restore.remapServiceUrls}).summary.recovery;
    }
    if (c.storage) await require('../commands/restore/steps/06-storage').storagePlan(dir,backupFilePath);
    if (c.edgeFunctions) {
      const {functions:expected,functions_count:count} = m.components.edge_functions;
      if (!Array.isArray(expected) || (count !== undefined && count !== expected.length))
        throw new Failure(5,'INVALID_FUNCTION_INVENTORY');
      const entries = await fs.readdir(path.join(dir,'edge-functions'),{withFileTypes:true}).catch(error=>{
        if (error.code==='ENOENT' && !expected.length && count===0) return [];
        throw error;
      });
      const actual = entries.filter(e=>e.isDirectory() && e.name !== '_shared').map(e=>e.name);
      if (!isDeepStrictEqual(actual.sort(),expected.map(f=>f.slug).sort()) ||
        expected.some(f=>!/^[-a-zA-Z0-9_]+$/.test(f.slug) || typeof f.verify_jwt !== 'boolean' ||
          !names.some(n=>n.startsWith('edge-functions/'+f.slug+'/') && /^index\.[cm]?[jt]sx?$/.test(n.slice(('edge-functions/'+f.slug+'/').length))))) throw new Failure(5,'INVALID_FUNCTION_INVENTORY');
    }
    for (const [enabled,pattern] of [[c.authSettings,/^auth-settings\.json$/],
      [c.realtimeSettings,/^realtime-settings\.json$/],[c.databaseSettings,/^database-settings-[\d@-]+\.json$/]]) {
      if (!enabled) continue;
      const matches = names.filter(n=>pattern.test(n));
      if (matches.length !== 1) throw new Failure(5,'MISSING_SETTINGS');
      const data = JSON.parse(await fs.readFile(path.join(dir,matches[0]),'utf8'));
      if ((data.database_settings || data).project_id !== m.project_id || !Object.keys(data.settings || data.database_settings || {}).length)
        throw new Failure(5,'INVALID_SETTINGS');
    }
    selected.recovery=require('../commands/restore/managed').inventory(m,c,disposition);
    return selected;
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (error.code==='MANAGED_DATA_REQUIRES_MIGRATION') throw new Failure(5,error.code,error.fields);
    throw new Failure(5,'UNREADABLE_BACKUP');
  }
}
module.exports = { backup, inspectArchive, inventory, steps };
