const {test} = require('node:test');
const assert = require('node:assert/strict');
const {classify,inventory} = require('../src/commands/restore/managed');
const {managed,buildRestore} = require('../src/commands/restore/dump');
const table=(schema,name,count=1)=>({schema,name,lines:Array(count).fill('private-canary')});
const sensitive=[table('vault','secrets',3),table('cron','job'),table('cron','job_run_details',2)];
const opt='defer-vault-cron';
test('default and unrecognized policies reject sensitive rows without values',()=>{
  for(const policy of [undefined,'ignore']) assert.throws(()=>classify(sensitive,managed,policy),
    {code:'MANAGED_DATA_REQUIRES_MIGRATION',fields:['cron','vault']});
});
test('explicit policy enumerates only known actions and leaves no sensitive content in SQL',()=>{
  const tables=[...sensitive,table('auth','schema_migrations'),table('storage','migrations'),table('cron','other',0)];
  const result=classify(tables,managed,opt);
  assert.deepEqual(result.pending.map(x=>[x.action,x.rows]),[
    ['REPROVISION_VAULT',3],['REVIEW_DISABLED_SCHEDULES',1],['ARCHIVE_CRON_HISTORY',2],
  ]);
  assert.equal(result.preserved.length,2);
  const built=buildRestore({sections:[{name:'foo',schema:'public',type:'TABLE',sql:'CREATE TABLE public.foo(i int);'}],tables},{managedData:opt});
  assert.deepEqual(built.summary.recovery,result);
  assert.doesNotMatch(JSON.stringify(built),/private-canary/);
});
test('homonyms in application schemas stay in scope, unknown provider rows always fail closed',()=>{
  assert.equal(classify([table('public','secrets'),table('public','job')],managed,opt).pending.length,0);
  for (const [schema,name] of [['cron','secrets'],['vault','migrations'],['storage','future'],['realtime','unhandled'],['pg_internal','private']])
    assert.throws(()=>classify([...sensitive,table(schema,name)],managed,opt),{code:'MANAGED_DATA_REQUIRES_MIGRATION'});
});
test('resource plan records selected and omitted components without reporting readiness',()=>{
  const ok={success:true};
  const {resources:r}=inventory({components:{migrations:ok,custom_roles:ok,realtime:ok}},
    {database:true,edgeFunctions:true,authSettings:true},{pending:[],preserved:[]});
  assert.equal(r.database,'VERIFY_ON_RESTORE');
  assert.equal(r.storage,'NOT_CAPTURED');
  assert.equal(r.realtimeSettings,'NOT_SELECTED');
  assert.equal(r.migrations,'PRESERVE_FILES_NO_REPLAY');
  assert.equal(r.customRoles,'REVIEW_ROLES_AND_GRANTS');
  assert.equal(r.functionSecrets,'CHECK_PROVIDER_SECRETS');
  assert.equal(r.email,'TEST_DELIVERY');
});

test('automation refuses strict restore before license and never reports a deferred restore as complete',async t=>{
  const fs=require('node:fs'),path=require('node:path');
  const {execute}=require('../src/automation/execute');
  const {inventory}=require('../src/automation/archive');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'managed-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'backup-test'),file=path.join(root,'config.json'),target='b'.repeat(20);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'db_cluster-1.backup.gz'),require('node:zlib').gzipSync([
    '-- Name: foo; Type: TABLE; Schema: public; Owner: postgres','CREATE TABLE public.foo(i int);',
    '-- Data for Name: secrets; Type: TABLE DATA; Schema: vault; Owner: postgres',
    'COPY vault.secrets (secret) FROM stdin;','private-canary','\\.','',
  ].join('\n')));
  fs.writeFileSync(path.join(dir,'backup-manifest.json'),JSON.stringify({status:'completed',success:true,
    failed_components:[],components:{database:{success:true}},format:1,postgres_major:17,
    project_id:'a'.repeat(20),files:await inventory(dir)}));
  const args=['restore','--non-interactive','--accept-terms','--backup-id','backup-test','--config',file,
    '--output-dir',root,'--confirm-target',target];
  const env={SMOONB_LICENSE_KEY:'test-key',SUPABASE_PROJECT_ID:target,SUPABASE_POSTGRES_MAJOR:'17',
    SUPABASE_DB_URL:'postgresql://postgres:unused@db.'+target+'.supabase.co:5432/postgres'};
  let charges=0,writes=0;
  const deps={tools:()=>{},sql:async()=>JSON.stringify({major:17,connect:true,occupied:false,create:true}),
    license:async()=>{charges++;},restoreSteps:{database:async ctx=>{
      assert.equal(ctx.managedData,opt);
      writes++;
      return {success:true,verified:true,schemaDigest:'c'.repeat(32)};
    }}};
  const go=async managedData=>{
    fs.writeFileSync(file,JSON.stringify({configVersion:1,restore:{managedData,components:{
      database:true,databaseSettings:false,edgeFunctions:false,authSettings:false,storage:false,realtimeSettings:false,
    }}}));
    return (await execute(args,env,deps)).report;
  };
  const strict=await go();
  assert.equal(strict.errors[0]?.code,'MANAGED_DATA_REQUIRES_MIGRATION');
  assert.deepEqual([charges,writes],[0,0]);
  const report=await go(opt);
  assert.equal(report.errors[0]?.code,'MANAGED_ACTION_REQUIRED');
  assert.deepEqual([charges,writes,report.exitCode,report.status],[1,1,1,'incomplete']);
  assert.equal(report.resourcePlan.pending[0].rows,1);
  assert.doesNotMatch(JSON.stringify(report),/private-canary/);
});

test('local provider internals stay on the destination and unknown rows still block',()=>{
  const names=['tenants','extensions','feature_flags'];
  const tables=names.map(n=>table('_realtime',n)).concat(table('storage_vectors','migrations'));
  const sections=['public','_analytics','_supavisor','storage_vectors','_realtime'].map(name=>
    ({type:'SCHEMA',schema:'-',name,sql:'CREATE SCHEMA '+name+';'}));
  sections.push({type:'TABLE',schema:'public',name:'foo',sql:'CREATE TABLE public.foo(i int);'});
  const plan=buildRestore({tables,sections});
  assert.equal(plan.summary.recovery.preserved.length,4);
  assert.doesNotMatch(plan.sql,/private-canary|CREATE SCHEMA (_realtime|storage_vectors|_analytics|_supavisor)/);
  for (const name of ['_analytics','_supavisor','_realtime','storage_vectors'])
    assert.throws(()=>classify([table(name,'future')],managed,opt),{code:'MANAGED_DATA_REQUIRES_MIGRATION'});
});
