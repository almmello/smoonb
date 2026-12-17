const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runSql } = require('../commands/restore/pg');
const {diagnostic} = require('../commands/restore/diagnostic');
const { management, planConfig, ConfigurationPlanError } = require('../commands/restore/management');
const { managed } = require('../commands/restore/dump');
const { runSupabase } = require('../utils/supabaseCli');
const { childEnv } = require('../utils/childEnv');
const { Failure } = require('./config');

async function space(directory) {
  let current = directory;
  for (;;) {
    try {
      if (!(await fs.stat(current)).isDirectory()) throw new Failure(2,'OUTPUT_NOT_DIRECTORY');
      await fs.access(current,fs.constants.W_OK);
      const stats = await fs.statfs(current);
      const available = stats.bavail * stats.bsize;
      if (!(available > 0)) throw new Failure(2,'NO_DISK_SPACE');
      return available;
    } catch (err) {
      if (err instanceof Failure) throw err;
      if (err.code !== 'ENOENT' || path.dirname(current) === current) throw new Failure(2,'OUTPUT_UNAVAILABLE');
      current = path.dirname(current);
    }
  }
}
function tools(context) {
  if (context.needsCli) {
    try {
      const version = runSupabase('', ['--version'], {env:childEnv(),stdio:'pipe',encoding:'utf8',timeout:20000}).trim();
      if (version !== require('../../package.json').dependencies.supabase) throw new Error();
    } catch { throw new Failure(2,'PACKAGED_CLI_UNAVAILABLE'); }
  }
  if (context.needsDb) {
    try {
      execFileSync('docker',['version','--format','{{.Server.Version}}'],{env:childEnv(),timeout:20000,windowsHide:true,stdio:'pipe'});
    } catch { throw new Failure(2,'DOCKER_UNAVAILABLE'); }
  }
}
function sqlProbe(plan) {
  const excluded = [...managed,'information_schema','supabase_migrations','supabase_vault'].map(x=>"'"+x+"'").join(',');
  const custom = "n.nspname NOT IN ("+excluded+") AND n.nspname !~ '^pg_'";
  const userObjects = 'SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE '+custom+
    " AND c.relkind IN ('r','v','m','f','p','S') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')";
  const probes = ["'major',current_setting('server_version_num')::int/10000",
    "'connect',has_database_privilege(current_database(),'CONNECT')"];
  if (!plan.restore && plan.components.database)
    probes.push("'readable',NOT EXISTS ("+userObjects+" AND c.relkind <> 'S' AND NOT has_table_privilege(c.oid,'SELECT'))");
  if (plan.restore && !plan.components.database && plan.components.storage)
    probes.push("'occupied',EXISTS (SELECT FROM storage.buckets) OR EXISTS (SELECT FROM storage.objects)");
  if (plan.restore && plan.components.database) {
    probes.push("'create',has_schema_privilege('public','CREATE')",
      "'occupied',EXISTS ("+userObjects+") OR EXISTS (SELECT FROM auth.users) OR EXISTS (SELECT FROM storage.buckets) OR EXISTS (SELECT FROM storage.objects) "+
      "OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE "+custom+" AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e'))");
  }
  return "BEGIN READ ONLY; SET LOCAL statement_timeout='20s'; SELECT json_build_object("+probes.join(',')+"); COMMIT;";
}
async function storageRead(target) {
  const response = await fetch(target.targetUrl+'/storage/v1/bucket',{
    headers:{apikey:target.targetServiceKey,Authorization:'Bearer '+target.targetServiceKey},
    signal:AbortSignal.timeout(30000),redirect:'error',
  });
  if (!response.ok) throw new Error();
  return response.json();
}
async function preflight(plan, context, report, deps = {}, auth, journal, selected) {
  const {components:c,restore} = plan;
  const target = { targetProjectId:context.projectId, targetUrl:context.supabaseUrl,
    targetAccessToken:context.accessToken, targetDatabaseUrl:context.databaseUrl, targetServiceKey:context.supabaseServiceKey };
  if (![22,24,26].includes(Number(process.versions.node.split('.')[0]))) throw new Failure(2,'UNSUPPORTED_NODE');
  const checks = report.checks = {node:process.version,availableBytes:await space(plan.directory)};
  (deps.tools || tools)(context);
  if (context.needsCli) checks.supabaseCli = require('../../package.json').dependencies.supabase;
  if (context.needsDb) {
    let result;
    try {
      result = JSON.parse(await (deps.sql || runSql)(context.databaseUrl,sqlProbe(plan),{postgresMajor:context.postgresMajor,timeout:180000}));
    } catch { throw new Failure(4,'DATABASE_PROBE_FAILED'); }
    if (result.major !== context.postgresMajor) throw new Failure(6,'SERVER_VERSION_MISMATCH');
    if (!result.connect || result.readable === false || result.create === false) throw new Failure(4,'DATABASE_PERMISSION_DENIED');
    if (restore && (c.database || c.storage) && result.occupied !== false && !journal?.done.database && !journal?.buckets.size) throw new Failure(6,'DESTINATION_NOT_EMPTY');
    checks.postgresMajor = result.major;
  }
  for (const [needed,endpoint] of [[c.auth || c.authSettings,'config/auth'],[c.realtime || c.realtimeSettings,'config/realtime'],
    [c.edgeFunctions,'functions'],[c.storage && !restore,'storage/buckets']]) {
    if (!needed) continue;
    try {
      const data = await (deps.management || management)(target,endpoint);
      if (endpoint.startsWith('config/') ? (!data || typeof data!=='object' || Array.isArray(data) || !Object.keys(data).length) : !Array.isArray(data)) throw new Error();
      if (restore && endpoint==='config/auth' && auth) {
        try {
          const patch = planConfig(endpoint,data,auth.desired,require('../commands/restore/auth-fields.json'),auth.writeOnly);
          if (journal?.done.authSettings && Object.keys(patch).some(k=>k!=='smtp_pass'))
            throw new Failure(6,'AUTH_CHANGED');
          checks.authPlan = 'compatible';
        } catch (e) {
          if (!(e instanceof ConfigurationPlanError)) throw e;
          const detail=diagnostic(e,'authSettings');
          throw new Failure(6,detail.code,detail.fields);
        }
      }
      if (restore && endpoint==='functions' && selected) {
        try {
          await require('../commands/restore/function-files').checkSecrets(
            selected.manifest.components.edge_functions,target,deps.management || management);
        } catch (e) {
          if (e instanceof require('../commands/restore/diagnostic').RestoreError)
            throw new Failure(6,e.code);
          throw e;
        }
      }
      if (restore && endpoint==='functions' && journal?.done.edgeFunctions) {
        const expected=selected.manifest.components.edge_functions.functions;
        if (expected.length!==data.length || expected.some(f=>!data.some(r=>r.slug===f.slug && r.verify_jwt===f.verify_jwt && r.status==='ACTIVE')) ||
            (data.length && require('../commands/restore/steps/04-edge-functions').fingerprint(data)!==journal.done.edgeFunctions.fingerprint))
          throw new Failure(6,'FUNCTIONS_CHANGED');
      } else if (restore && endpoint==='functions' && data.length) throw new Failure(6,'DESTINATION_FUNCTIONS_EXIST');
      checks[endpoint] = 'readable';
    } catch (err) {
      if (err instanceof Failure) throw err;
      throw new Failure(4,'MANAGEMENT_READ_FAILED',[endpoint]);
    }
  }
  if (c.storage) {
    try {
      const buckets = await (deps.storage || storageRead)(target);
      if (!Array.isArray(buckets)) throw new Error();
      if (restore && journal?.resuming) {
        const storage = require('../commands/restore/steps/06-storage');
        const inventory=await storage.storagePlan(selected.path,path.join(selected.path,selected.backupFile));
        try { await storage.verifyReceipts(inventory,target,journal,buckets,context.postgresMajor,plan.config.restore.remapServiceUrls); }
        catch { throw new Failure(6,'STORAGE_CHANGED'); }
      } else if (restore && buckets.length) throw new Failure(6,'DESTINATION_BUCKETS_EXIST');
      checks.storage = 'readable';
    } catch (err) {
      if (err instanceof Failure) throw err;
      throw new Failure(4,'STORAGE_READ_FAILED');
    }
  }
  if (journal?.done.database) {
    try {
      await require('../commands/restore/steps/03-database')({
        backupFilePath:path.join(selected.path,selected.backupFile),targetDatabaseUrl:context.databaseUrl,
        sourceProjectId:selected.projectId,targetProjectId:context.projectId,postgresMajor:context.postgresMajor,
        remapUrls:plan.config.restore.remapServiceUrls,verifyOnly:true,managedData:plan.config.restore.managedData,
        expectedSchema:journal.done.database.schemaDigest,
      });
      checks.databaseReverified = true;
    } catch { throw new Failure(6,'RESTORED_DATABASE_CHANGED'); }
  }
  if (plan.check && !plan.oidc) report.warnings.push('LICENSE_NOT_VALIDATED');
  if (plan.check) report.warnings.push('WRITE_ACCESS_NOT_TESTED');
  return target;
}
module.exports = {preflight,sqlProbe};
