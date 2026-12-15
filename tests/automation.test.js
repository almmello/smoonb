const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const {configure,credentials} = require('../src/automation/config');
const {execute} = require('../src/automation/execute');
const {cliInvocation,childEnv} = require('../src/utils/childEnv');
const {preflight} = require('../src/automation/preflight');
const realtime = require('../src/commands/restore/steps/08-realtime-settings');
const auth = require('../src/commands/restore/steps/05-auth-settings');
const source = 'a'.repeat(20), target = 'b'.repeat(20);
const password = 'x&$@:#%/ ?ç!123';
const flags = ['--non-interactive','--accept-terms'];
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'smoonb-automation-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file = path.join(root,'config.json');
  const env = {SUPABASE_PROJECT_ID:source,SMOONB_LICENSE_KEY:'demo-license',SUPABASE_ACCESS_TOKEN:'demo-access'};
  const config = {configVersion:1,output:{directory:root},backup:{database:false,databaseSettings:false,
    customRoles:false,databaseSeparated:false,edgeFunctions:false,migrations:false,storage:false},
  restore:{components:{database:false,databaseSettings:false,storage:false,edgeFunctions:false}}};
  const save = ()=>fs.writeFileSync(file,JSON.stringify(config));
  save();
  const args = [...flags,'--config',file];
  const deps = {license:async()=>{},management:async()=>({enabled:true}),backupSteps:{
    auth:['auth_settings',async ({backupDir,projectId})=>{
      fs.writeFileSync(path.join(backupDir,'auth-settings.json'),JSON.stringify({
        project_id:projectId,settings:{smtp_host:'mail.invalid'},secrets:{smtp_pass:{requires_input:true}}}));
      return {success:true};
    }],
    realtime:['realtime',async({backupDir,projectId})=>{
      fs.writeFileSync(path.join(backupDir,'realtime-settings.json'),JSON.stringify({
        project_id:projectId,settings:{private_only:false,max_events_per_second:100}}));
      return {success:true};
    }],
  }};
  return {env,args,root,file,config,save,deps};
}
async function scenario(t) {
  const f = fixture(t);
  const {report} = await execute(['backup',...f.args],f.env,f.deps);
  assert.equal(report.exitCode,0);
  f.dir = path.join(f.root,report.backupId);
  f.restore = ['restore',...f.args,'--backup-id',report.backupId,'--confirm-target',target];
  f.env = {...f.env,SUPABASE_PROJECT_ID:target,SUPABASE_SMTP_PASSWORD:password};
  return f;
}

test('closed stdin: CLI emits just one report, no fallback to local credentials',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'.env.local'),'SMOONB_LICENSE_KEY=do-not-read');
  for(const args of [['backup'],['restore'],['backup',...f.args],['check','--non-interactive','--unknown',password]]) {
    const p=spawnSync(process.execPath,[path.resolve(__dirname,'../bin/smoonb.js'),...args],{
      cwd:f.root,env:childEnv(),encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe'],windowsHide:true});
    assert.equal(p.status,2);
    assert.equal(p.stderr,'');
    const report=JSON.parse(p.stdout);
    assert.equal(report.exitCode,2);
    assert.equal(report.reportVersion,1);
    if (args.length===5 && args[0]==='backup') assert.ok(report.errors[0].fields.includes('SMOONB_LICENSE_KEY'));
    assert.ok(!p.stdout.includes(password));
  }
  assert.equal(fs.readFileSync(path.join(f.root,'.env.local'),'utf8'),'SMOONB_LICENSE_KEY=do-not-read');
  assert.deepEqual(fs.readdirSync(f.root).sort(),['.env.local','config.json']);
});
test('configuration is strict and output CLI > environment > file',t=>{
  const f=fixture(t);
  const args=['backup',...f.args];
  const env={...f.env,SMOONB_OUTPUT_DIR:'environment'};
  assert.equal(configure(args,env).directory,path.resolve('environment'));
  assert.equal(configure([...args,'--output-dir','explicit'],env).directory,path.resolve('explicit'));
  for(const invalid of [{},{configVersion:2},{configVersion:1,backup:{unknown:true}},{configVersion:1,backup:{database:false}},
    {configVersion:1,restore:{realtimeLimits:'auto'}},{configVersion:1,restore:{requireEmptyTarget:false}},
    {configVersion:1,backup:{storage:'no'}},{configVersion:1,backup:{localEnvironment:true}}]) {
    fs.writeFileSync(f.file,JSON.stringify(invalid));
    assert.throws(()=>configure(args,env),{exit:2});
  }
});
test('API-only check uses no SQL, no license or disk writes; failed GET remains visible',async t=>{
  const f=fixture(t);
  delete f.env.SMOONB_LICENSE_KEY;
  const args=['check',...f.args];
  let calls=0;
  f.deps.license=f.deps.sql=async()=>{calls++;};
  const {report}=await execute(args,f.env,f.deps);
  assert.equal(report.exitCode,0);
  assert.ok(report.warnings.includes('LICENSE_NOT_VALIDATED'));
  assert.equal(calls,0);
  assert.deepEqual(fs.readdirSync(f.root),['config.json']);
  f.deps.management=async()=>{throw Error(password);};
  const bad=await execute(args,f.env,f.deps);
  assert.equal(bad.report.exitCode,4);
  assert.ok(!JSON.stringify(bad).includes(password));
});
test('license denials and service failure stop before exporting anything',async t=>{
  const f=fixture(t);
  for(const [denial,expected] of [['LICENSE_ALREADY_BOUND',3],['INVALID_LICENSE_KEY',3],[undefined,4]]) {
    const result=await execute(['backup',...f.args],f.env,{...f.deps,license:async()=>{throw Object.assign(Error(password),{denial});}});
    assert.equal(result.report.exitCode,expected);
    assert.ok(!JSON.stringify(result).includes(password));
    assert.deepEqual(fs.readdirSync(f.root),['config.json']);
  }
});
test('backup preserves successful files on partial failure; restore refuses incomplete backup',async t=>{
  const f=fixture(t);
  f.deps.backupSteps.realtime[1]=async()=>{throw Error(password);};
  const {report}=await execute(['backup',...f.args],f.env,f.deps);
  assert.equal(report.exitCode,1);
  const dir=path.join(f.root,report.backupId);
  const manifest=fs.readFileSync(path.join(dir,'backup-manifest.json'),'utf8');
  assert.equal(JSON.parse(manifest).status,'incomplete');
  assert.ok(!manifest.includes(password));
  assert.ok(fs.existsSync(path.join(dir,'auth-settings.json')));
  assert.ok(!fs.existsSync(path.join(dir,'env')));
  const result=await execute(['restore',...f.args,'--backup-id',report.backupId,'--confirm-target',target],
    {...f.env,SUPABASE_PROJECT_ID:target},f.deps);
  assert.equal(result.report.exitCode,5);
});
test('integrity, source, explicit target and SMTP fail before any API or license call',async t=>{
  const f=await scenario(t);
  let calls=0;
  f.deps.license=f.deps.management=async()=>{calls++;};
  for(const [argv,env,exit] of [[f.restore,{...f.env,SUPABASE_SMTP_PASSWORD:''},2],
    [f.restore,{...f.env,SUPABASE_PROJECT_ID:source},6],
    [[...f.restore.slice(0,-1),source],{...f.env,SUPABASE_PROJECT_ID:source},6]]) {
    assert.equal((await execute(argv,env,f.deps)).report.exitCode,exit);
  }
  fs.appendFileSync(path.join(f.dir,'auth-settings.json'),' ');
  assert.equal((await execute(f.restore,f.env,f.deps)).report.exitCode,5);
  assert.equal(calls,0);
});
test('real restore runner with simulated API, SMTP and strict/retained capacity differences',async t=>{
  const f=await scenario(t);
  let sent;
  f.deps.restoreSteps={
    authSettings:ctx=>auth(ctx,{request:async(_target,_route,options)=>{
      if(options?.method==='PATCH') sent=options.body.smtp_pass;
      return {smtp_host:'mail.invalid'};
    }}),
    realtimeSettings:ctx=>realtime(ctx,{request:async()=>({private_only:false,max_events_per_second:20}),
      wait:async()=>{},confirmLimits:()=>assert.fail('should not prompt')}),
  };
  const first=await execute(f.restore,f.env,f.deps);
  assert.equal(first.report.exitCode,1);
  assert.equal(sent,password);
  assert.equal(first.report.components.realtimeSettings.status,'failed');
  assert.ok(!fs.readFileSync(path.join(f.root,first.report.restoreId,'report.json'),'utf8').includes(password));
  f.config.restore.realtimeLimits='keep-destination';
  f.config.restore.components.authSettings=false;
  f.save();
  sent=undefined;
  const {report}=await execute(f.restore,f.env,f.deps);
  assert.equal(report.exitCode,0);
  assert.equal(sent,undefined);
  assert.ok(report.warnings.includes('REALTIME_LIMITS_RETAINED'));
  assert.equal(report.components.realtimeSettings.differences[0].destination_value,20);
  f.deps.restoreSteps.realtimeSettings=ctx=>realtime(ctx,{request:async()=>({private_only:true,max_events_per_second:20}),wait:async()=>{}});
  assert.equal((await execute(f.restore,f.env,f.deps)).report.exitCode,1);
});
test('pinned CLI receives password through env only, unrelated secrets stay out',()=>{
  const url='postgres://postgres:'+encodeURIComponent(password)+'@db.'+source+'.supabase.co/postgres';
  const plan=configure(['backup',...flags],{});
  const env={SUPABASE_PROJECT_ID:source,SUPABASE_DB_URL:url,SUPABASE_POSTGRES_MAJOR:'17',SUPABASE_ACCESS_TOKEN:'secret',
    SMOONB_LICENSE_KEY:'secret',SUPABASE_SERVICE_ROLE_KEY:'secret',UNRELATED_KEY:'secret'};
  const ctx=credentials(plan,env);
  const out=cliInvocation(['db','dump','--db-url',ctx.databaseUrl],env);
  assert.equal(out.env.PGPASSWORD,password);
  assert.equal(new URL(out.argv[3]).password,'');
  assert.ok(!JSON.stringify(out).includes('secret'));
  assert.throws(()=>credentials(plan,{...env,SUPABASE_PROJECT_ID:target}),{exit:6});
});
test('database preflight refuses occupied targets and server major drift',async t=>{
  const f=fixture(t);
  const plan={restore:true,components:{database:true},directory:f.root};
  for (const result of [{major:17,occupied:true,connect:true},{major:15,occupied:false,connect:true}]) {
    await assert.rejects(preflight(plan,{needsDb:true,postgresMajor:17},{},{tools:()=>{},sql:async(_url,sql)=>{
      assert.match(sql,/BEGIN READ ONLY/);
      return JSON.stringify(result);
    }}),{exit:6});
  }
});

test('real backup and restore steps with simulated HTTPS handle empty Functions and protect a changed destination',async t=>{
  const f=fixture(t);
  f.config.backup.edgeFunctions=f.config.restore.components.edgeFunctions=true;
  f.save();
  let reads=0;
  let addedAt=Infinity;
  let writes=0;
  t.mock.method(global,'fetch',async (url,options)=>{
    if (options.method && options.method!=='GET') writes++;
    if (url.endsWith('/functions')) return Response.json(++reads>=addedAt ? [{slug:'new-function'}] : []);
    if (url.endsWith('/config/auth')) return Response.json({site_url:'https://example.org'});
    if (url.endsWith('/config/realtime')) return Response.json({private_only:true});
    throw Error('unexpected request');
  });
  const deps={license:async()=>{}, tools:()=>{}};
  const saved=await execute(['backup',...f.args],f.env,deps);
  assert.equal(saved.report.exitCode,0);
  assert.equal(saved.report.components.edgeFunctions.functions_count,0);
  const args=['restore',...f.args,'--backup-id',saved.report.backupId,'--confirm-target',target];
  const env={...f.env,SUPABASE_PROJECT_ID:target};
  const applied=await execute(args,env,deps);
  assert.equal(applied.report.exitCode,0);
  assert.equal(applied.report.components.edgeFunctions.functions_count,0);
  assert.equal(applied.report.components.authSettings.verified,true);
  assert.equal(applied.report.components.realtimeSettings.verified,true);
  addedAt=reads+2;
  const changed=await execute(args,env,deps);
  assert.equal(changed.report.exitCode,1);
  assert.equal(changed.report.components.edgeFunctions.status,'failed');
  assert.equal(writes,0);
});

test('storage-only restore checks database inventory even when the API sees no buckets',async t=>{
  const f=fixture(t);
  const plan={restore:true,components:{storage:true},directory:f.root};
  await assert.rejects(preflight(plan,{needsDb:true,postgresMajor:17},{},{
    tools:()=>{},storage:async()=>[],sql:async(_url,sql)=>{
      assert.match(sql,/SELECT FROM storage\.objects/);
      return JSON.stringify({major:17,connect:true,occupied:true});
    }
  }),{exit:6});
});

test('read-only Auth planning catches unknown divergent fields before license or writes',async t=>{
  const f=await scenario(t);
  const {planConfig,ConfigurationPlanError}=require('../src/commands/restore/management');
  assert.throws(()=>planConfig('config/auth',{key:false},{key:true},[]),ConfigurationPlanError);
  const data=path.join(f.dir,'auth-settings.json');
  const settings=JSON.parse(fs.readFileSync(data));
  settings.settings.security_flag=true;
  fs.writeFileSync(data,JSON.stringify(settings));
  const filename=path.join(f.dir,'backup-manifest.json');
  const m=JSON.parse(fs.readFileSync(filename));
  m.files=await require('../src/automation/archive').inventory(f.dir);
  fs.writeFileSync(filename,JSON.stringify(m));
  let authorized=false;
  f.deps.license=async()=>{authorized=true;};
  for (const args of [f.restore,['check','--operation','restore',...f.restore.slice(1)]]) {
    const {report}=await execute(args,f.env,f.deps);
    assert.equal(report.exitCode,6);
    assert.deepEqual(report.errors,[{code:'CONFIG_INCOMPATIBLE',fields:['unknown_field']}]);
  }
  assert.equal(authorized,false);
});

test('resume binds plan, license, destination and backup and skips only revalidated stages',async t=>{
  const f=await scenario(t);
  let writes=0;
  f.deps.management=async()=>({smtp_host:'mail.invalid'});
  f.deps.restoreSteps={authSettings:async()=>{writes++;return {success:true,verified:true};},
    realtimeSettings:async()=>{throw Error(password);}};
  const first=(await execute(f.restore,f.env,f.deps)).report;
  assert.equal(first.exitCode,1);
  assert.equal(first.errors[0].detail.stage,'realtimeSettings');
  assert.ok(!JSON.stringify(first).includes(password));
  const args=[...f.restore,'--resume',first.restoreId];
  const blocked = async (argv=args,env=f.env) => assert.equal((await execute(argv,env,f.deps)).report.exitCode,6);
  await blocked(args,{...f.env,SMOONB_LICENSE_KEY:'other'});
  const other='c'.repeat(20);
  await blocked(args.map(k=>k===target?other:k),{...f.env,SUPABASE_PROJECT_ID:other});
  f.config.restore.remapServiceUrls=false;f.save();
  await blocked();
  f.config.restore.remapServiceUrls=true;f.save();
  const journal=path.join(f.root,first.restoreId,'journal.jsonl');
  const bytes=fs.readFileSync(journal,'utf8');
  assert.ok(!bytes.includes(f.env.SMOONB_LICENSE_KEY) && !bytes.includes(password));
  fs.writeFileSync(journal,bytes.replace('done','other'));
  await blocked();
  fs.writeFileSync(journal,bytes);
  f.deps.management=async()=>({smtp_host:'changed.invalid'});
  await blocked();
  f.deps.management=async()=>({smtp_host:'mail.invalid'});
  f.deps.restoreSteps.realtimeSettings=async()=>({success:true,verified:true});
  const result=(await execute(args,f.env,f.deps)).report;
  assert.equal(result.exitCode,0);
  assert.equal(result.components.authSettings.resumed,true);
  assert.equal(writes,1);
  await blocked();
  assert.equal((await execute([...f.restore,'--resume','../outside'],f.env,f.deps)).report.exitCode,2);
});

function github(t) {
  const f=fixture(t);
  delete f.env.SMOONB_LICENSE_KEY;
  Object.assign(f.env,{GITHUB_ACTIONS:'true',ACTIONS_ID_TOKEN_REQUEST_URL:'https://run-qa.actions.githubusercontent.com/token?key=example',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'runner-example'});
  f.args.push('--auth','github-oidc');
  const messages=[];
  f.deps.license=()=>assert.fail('No machine fallback');
  f.deps.oidcFetch=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if (!options.body) {
      messages.push(new URL(url).searchParams.get('audience'));
      return Response.json({value:'signed.synthetic.token'});
    }
    assert.equal(url,'https://www.smoonb.com/v1/license/github');
    assert.equal(options.headers.Authorization,'Bearer signed.synthetic.token');
    assert.equal(messages.pop(),url+'/'+require('node:crypto').createHash('sha256').update(options.body).digest('hex'));
    const {phase,requestId}=JSON.parse(options.body);
    messages.push({phase,requestId});
    return Response.json({allow:true,phase,requestId});
  };
  return {...f,messages};
}
test('GitHub check is explicit, non-consuming and independent from local licensing',async t=>{
  const {args,env,deps,messages}=github(t);
  const {report}=await execute(['check',...args],env,deps);
  assert.equal(report.exitCode,0);
  assert.deepEqual(messages.map(m=>m.phase),['check']);
  assert.deepEqual(report.warnings,['WRITE_ACCESS_NOT_TESTED']);
  assert.equal(report.checks.githubOidc,'checked');
  assert.doesNotMatch(JSON.stringify(report),/runner-example|synthetic|githubusercontent/);
  assert.deepEqual(childEnv({ACTIONS_ID_TOKEN_REQUEST_TOKEN:'abc',SMOONB_JOURNAL_KEY:'abc'}),{});
});
test('GitHub backup closes a single logical execution and retries with a fresh JWT',async t=>{
  const {args,env,deps,messages}=github(t);
  const request=deps.oidcFetch;
  deps.oidcFetch=async (...args)=>{
    const result=await request(...args);
    if (args[1].body && messages.length===1) throw Error('signed.synthetic.token');
    return result;
  };
  const {report}=await execute(['backup',...args],env,deps);
  assert.equal(report.exitCode,0);
  assert.deepEqual(messages.map(m=>m.phase),['start','start','completed']);
  assert.equal(new Set(messages.map(m=>m.requestId)).size,1);
});
test('GitHub denies mixed or missing credentials, unsafe hosts, wrong responses and failed closure',async t=>{
  const {args,env,deps}=github(t);
  const run=async (patch={},mock=deps.oidcFetch)=> (await execute(['backup',...args],{...env,...patch},{...deps,oidcFetch:mock})).report;
  for(const patch of [{SMOONB_LICENSE_KEY:'machine'},{GITHUB_ACTIONS:''},{ACTIONS_ID_TOKEN_REQUEST_URL:'https://run.actions.githubusercontent.com.evil.invalid/'}])
    assert.equal((await run(patch)).exitCode,2);
  const invalid=async(url,opts)=>opts.body?Response.json({allow:'true',reasonCode:'runner-example'}):deps.oidcFetch(url,opts);
  const denied=await run({},invalid);
  assert.equal(denied.exitCode,3);
  assert.doesNotMatch(JSON.stringify(denied),/runner-example/);
  const failed=await run({},(url,opts)=>opts.body&&JSON.parse(opts.body).phase==='completed'?invalid(url,opts):deps.oidcFetch(url,opts));
  assert.equal(failed.exitCode,4);
  assert.equal(failed.status,'incomplete');
  assert.equal(failed.errors[0].code,'OIDC_FINALIZATION_UNCONFIRMED');
});
test('OIDC restore requires its independent resume secret',t=>{
  const {args,env}=github(t);
  const plan=configure(['restore',...args,'--backup-id','backup-test','--confirm-target',source],env);
  assert.throws(()=>credentials(plan,env),/JOURNAL_KEY_REQUIRED/);
  assert.equal(credentials(plan,{...env,SMOONB_JOURNAL_KEY:'a'.repeat(64)}).projectId,source);
});
