const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const functions = require('../src/commands/restore/steps/04-edge-functions');
const {openJournal} = require('../src/automation/journal');
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase25-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('file-only archive requires positive proof of zero functions and empty destination',async t=>{
  const backupPath=temp(t);
  const run=(functionInventory,existing=[])=>functions({backupPath,functionInventory,requireEmptyTarget:true},
    {request:async()=>existing,deploy:()=>assert.fail()});
  const empty={success:true,functions:[],functions_count:0};
  assert.equal((await run(empty)).verified,true);
  for (const invalid of [undefined,{...empty,success:false},{...empty,functions:[{}]},{...empty,functions_count:1}])
    await assert.rejects(run(invalid));
  await assert.rejects(run(empty,[{}]),/overwrite/);
});
test('authenticated failure receipts travel between runners and reject drift or completion',t=>{
  const plan={directory:temp(t),backupId:'original',config:{restore:{}}};
  const open=(p,target='destination')=>openJournal(p,{projectId:target},{manifest:{files:[]}},'fixture');
  const a=open(plan);
  a.append({type:'done',name:'database',result:{verified:true}});
  a.append({type:'failed',stage:'databaseSettings'});
  const next={...plan,directory:temp(t),resume:a.id};
  fs.cpSync(a.dir,path.join(next.directory,a.id),{recursive:true});
  assert.throws(()=>open(next,'other'),/INVALID_RESUME_STATE/);
  assert.throws(()=>open({...next,backupId:'other'}),/INVALID_RESUME_STATE/);
  const b=open(next);
  assert.equal(b.done.database.verified,true);
  b.append({type:'resume'});
  b.append({type:'completed'});
  assert.throws(()=>open(next),/INVALID_RESUME_STATE/);
});
