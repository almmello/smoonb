const fs = require('node:fs/promises');
const path = require('node:path');
const { openJournal } = require('./journal');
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
    for (const key of ['tables','rows','triggers_verified','total_files','buckets_count','remapped_files','functions_count','extensions_count','settings_count','fields_verified']) {
      if (Number.isSafeInteger(result[key])) report.components[name][key] = result[key];
    }
    if (result.resumed) report.components[name].resumed = true;
    if (result.configuration_readback_verified) report.components[name].configuration_readback_verified = true;
    if (result.accepted_differences) {
      report.warnings.push('REALTIME_LIMITS_RETAINED');
      report.components[name].differences = result.accepted_differences;
    }
    if (result.unapplied_limits) report.components[name].differences = result.unapplied_limits;
    if (result.email_delivery_verified === false) report.warnings.push('SMTP_DELIVERY_NOT_VERIFIED');
  }
}
async function authorizeOperation(plan,context,report,deps,env) {
  if (!plan.oidc) return authorize(plan,deps.license || license);
  plan.finish = await require('./oidc').authorizeGitHub(plan,context,env,deps.oidcFetch);
  report.checks.githubOidc = plan.check ? 'checked' : 'authorized';
}

async function restore(plan,context,selected,auth,report,deps,env) {
  const lock = path.join(plan.directory,'.restore-'+context.projectId+'.lock');
  try { await fs.mkdir(lock); } catch { throw new Failure(6,'DESTINATION_LOCKED'); }
  try {
    const journalKey = plan.oidc ? env.SMOONB_JOURNAL_KEY : env.SMOONB_LICENSE_KEY;
    if (plan.oidc) plan.restoreId = plan.resume || 'restore-'+require('node:crypto').randomUUID();
    let journal;
    if (plan.resume) journal = openJournal(plan,context,selected,journalKey);
    const target = await preflight(plan,context,report,deps,auth,journal,selected);
    await authorizeOperation(plan,context,report,deps,env);
    journal ??= openJournal(plan,context,selected,journalKey);
    const processDir = journal.dir;
    report.restoreId = journal.id;
    if (plan.resume) {
      const prior = path.join(processDir,'report.json');
      // A fresh runner can import just the authenticated journal.
      try {
        if (!(await fs.lstat(prior)).isFile()) throw new Failure(6,'INVALID_RESUME_STATE');
        await fs.copyFile(prior,path.join(processDir,'attempt-'+require('node:crypto').randomUUID()+'.json'));
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      journal.append({type:'resume'});
    }
    try {
      const results = await runRestore({
        journal,processDir,selectedBackup:selected,targetProject:target,components:plan.components,
        postgresMajor:context.postgresMajor, remapUrls:plan.config.restore.remapServiceUrls,
        managedData:plan.config.restore.managedData,
        realtimeLimits:plan.config.restore.realtimeLimits,
        requireEmptyTarget:plan.config.restore.requireEmptyTarget,
      },deps.restoreSteps,{prepareAuthConfig:async()=>auth});
      restoreSummary(results,report);
      journal.append({type:selected.recovery.pending.length?'requires_action':'completed'});
    } catch {
      const progress = JSON.parse(await fs.readFile(path.join(processDir,'report.json'),'utf8'));
      if (progress.status!=='failed' || !progress.failed_component || !progress.error)
        throw new Failure(6,'RESTORE_OUTCOME_UNKNOWN');
      restoreSummary(progress.results,report);
      journal.append({type:'failed',stage:progress.failed_component,
        ...(plan.oidc ? {requestId:plan.oidcRequestId} : {})});
      report.recovery = {restoreId:journal.id,requiresRevalidation:true,
        completedComponents:Object.keys(journal.done),nextAction:'REVALIDATE_BEFORE_RESUME'};
      const failure = new Failure(1,'RESTORE_STOPPED',[progress.failed_component]);
      failure.detail = progress.error;
      throw failure;
    }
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
      report.resourcePlan=selected.recovery;
      for (const item of selected.recovery.pending) report.warnings.push(item.action);
      for (const action of ['REVIEW_ROLES_AND_GRANTS','CHECK_PROVIDER_SECRETS'])
        if (Object.values(selected.recovery.resources).includes(action)) report.warnings.push(action);
      if (plan.components.authSettings) {
        try {
          auth = await prepareAuth({backupPath:selected.path,targetProject:{targetProjectId:context.projectId},
            remapUrls:plan.config.restore.remapServiceUrls},
          {interactive:false,smtpPassword:env.SUPABASE_SMTP_PASSWORD});
        } catch { throw new Failure(2,'AUTH_INPUT_REQUIRED',['SUPABASE_SMTP_PASSWORD']); }
      }
    }
    if (!plan.check && plan.restore) await restore(plan,context,selected,auth,report,deps,env);
    else {
      await preflight(plan,context,report,deps,auth,undefined,selected);
      if (plan.oidc || !plan.check) await authorizeOperation(plan,context,report,deps,env);
      if (!plan.check) {
        await backup(plan,context,report,deps.backupSteps);
      }
    }
    if (!plan.check && selected?.recovery.pending.length)
      throw new Failure(1,'MANAGED_ACTION_REQUIRED',selected.recovery.pending.map(x=>x.resource));
    report.status = report.warnings.length ? 'success_with_warnings' : 'success';
    report.exitCode = 0;
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(7,'UNEXPECTED_ERROR');
    if (failure.exit === 1) report.status = 'incomplete';
    report.errors.push({code:failure.message,fields:failure.fields,...(failure.detail?{detail:failure.detail}:{})});
    report.exitCode = failure.exit;
  }
  if (plan?.finish && !plan.check) {
    try { await plan.finish(report.exitCode===0?'completed':'failed'); }
    catch {
      report.errors.push({code:'OIDC_FINALIZATION_UNCONFIRMED',fields:[]});
      if (!report.exitCode) { report.status='incomplete'; report.exitCode=4; }
    }
  }
  report.durationSeconds = (Date.now()-started)/1000;
  return {report,format:plan?.report || 'json',language:plan?.config.language || 'en'};
}
module.exports = {execute};
