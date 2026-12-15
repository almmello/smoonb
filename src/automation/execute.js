const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { configure, credentials, Failure } = require('./config');
const { backup, inspectArchive } = require('./archive');
const { preflight } = require('./preflight');
const { prepareAuth } = require('../commands/restore/auth');
const { runRestore } = require('../commands/restore/runner');
const license = require('../commands/backup/steps/00-license');

async function authorize(plan, validate) {
  try {
    await validate({command:plan.operation,nonInteractive:true});
  } catch (error) {
    if (!error.denial) throw new Failure(4,'LICENSE_SERVICE_UNAVAILABLE');
    const reasons = ['LICENSE_ALREADY_BOUND','LICENSE_REVOKED','LIMIT_REACHED','INVALID_LICENSE_KEY','NO_ACTIVE_ACCESS','CLI_VERSION_TOO_OLD'];
    throw new Failure(3,reasons.includes(error.denial) ? error.denial : 'LICENSE_DENIED');
  }
}
function restoreSummary(results, report) {
  for (const [name,result] of Object.entries(results)) {
    report.components[name] = {status:result.status,verified:!!result.verified};
    for (const key of ['total_files','buckets_count','remapped_files','functions_count','extensions_count','settings_count','fields_verified']) {
      if (Number.isSafeInteger(result[key])) report.components[name][key] = result[key];
    }
    if (result.accepted_differences) {
      report.warnings.push('REALTIME_LIMITS_RETAINED');
      report.components[name].differences = result.accepted_differences;
    }
    if (result.unapplied_limits) report.components[name].differences = result.unapplied_limits;
    if (result.email_delivery_verified === false) report.warnings.push('SMTP_DELIVERY_NOT_VERIFIED');
  }
}
async function restore(plan,context,target,selected,auth,report,deps) {
  const processDir = path.join(plan.directory,'restore-'+randomUUID());
  await fs.mkdir(processDir,{mode:0o700});
  report.restoreId = path.basename(processDir);
  const lock = path.join(plan.directory,'.restore-'+context.projectId+'.lock');
  try { await fs.mkdir(lock); } catch { throw new Failure(6,'DESTINATION_LOCKED'); }
  try {
    const results = await runRestore({
      processDir,selectedBackup:selected,targetProject:target,components:plan.components,
      postgresMajor:context.postgresMajor, remapUrls:plan.config.restore.remapServiceUrls,
      realtimeLimits:plan.config.restore.realtimeLimits,
      requireEmptyTarget:plan.config.restore.requireEmptyTarget,
    },deps.restoreSteps,{prepareAuthConfig:async()=>auth});
    restoreSummary(results,report);
  } catch {
    const progress = JSON.parse(await fs.readFile(path.join(processDir,'report.json'),'utf8'));
    restoreSummary(progress.results,report);
    throw new Failure(1,'RESTORE_STOPPED',[progress.failed_component]);
  } finally { await fs.rmdir(lock); }
}

async function execute(argv,env=process.env,deps={}) {
  const started = Date.now();
  const report = {reportVersion:1,operation:argv[0],version:require('../../package.json').version,
    status:'failed',components:{},warnings:[],errors:[]};
  let plan;
  try {
    plan = configure(argv,env);
    const context = credentials(plan,env);
    let selected, auth;
    if (plan.check) report.checkFor = plan.operation;
    if (plan.restore) {
      report.backupId = plan.backupId;
      selected = await inspectArchive(plan,context);
      if (plan.components.authSettings) {
        try {
          auth = await prepareAuth({backupPath:selected.path,targetProject:{targetProjectId:context.projectId},
            remapUrls:plan.config.restore.remapServiceUrls},
          {interactive:false,smtpPassword:env.SUPABASE_SMTP_PASSWORD});
        } catch { throw new Failure(2,'AUTH_INPUT_REQUIRED',['SUPABASE_SMTP_PASSWORD']); }
      }
    }
    const target = await preflight(plan,context,report,deps);
    if (!plan.check) {
      await authorize(plan,deps.license || license);
      if (plan.restore) await restore(plan,context,target,selected,auth,report,deps);
      else await backup(plan,context,report,deps.backupSteps);
    }
    report.status = report.warnings.length ? 'success_with_warnings' : 'success';
    report.exitCode = 0;
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(7,'UNEXPECTED_ERROR');
    if (failure.exit === 1) report.status = 'incomplete';
    report.errors.push({code:failure.message,fields:failure.fields});
    report.exitCode = failure.exit;
  }
  report.durationSeconds = (Date.now()-started)/1000;
  return {report,format:plan?.report || 'json',language:plan?.config.language || 'en'};
}
module.exports = {execute};
