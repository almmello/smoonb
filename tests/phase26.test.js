const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {mergeSources,secretNames,checkSecrets}=require('../src/commands/restore/function-files');
const {openJournal}=require('../src/automation/journal');
function temp(t){
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'phase26-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('shared files must be identical',async t=>{
  const dir=temp(t), from=path.join(dir,'source'),to=path.join(dir,'dest');
  fs.mkdirSync(from);
  const file=path.join(from,'shared.ts');
  fs.writeFileSync(file,'a');
  await mergeSources(from,to);
  await mergeSources(from,to);
  fs.writeFileSync(file,'b');
  await assert.rejects(mergeSources(from,to),/Incompatible/);
  assert.equal(fs.readFileSync(path.join(to,'shared.ts'),'utf8'),'a');
});
test('custom secret names require provisioning',async()=>{
  const list=[{name:'SUPABASE_URL'},{name:'CUSTOM',value:'private'}];
  const inventory={required_secrets:secretNames(list)};
  assert.deepEqual(inventory.required_secrets,['CUSTOM']);
  await assert.rejects(checkSecrets(inventory,{},async()=>[]));
  await checkSecrets(inventory,{},async()=>list);
});
test('OIDC resume requires a signed previous request',t=>{
  const plan={directory:temp(t),config:{restore:{}},oidc:true};
  const open=()=>openJournal(plan,{projectId:'target'},{manifest:{}},'key');
  const j=open();
  plan.resume=j.id;
  j.append({type:'failed'});
  assert.throws(open);
  const requestId=require('node:crypto').randomUUID();
  j.append({type:'failed',requestId});
  open();
  assert.equal(plan.previousRequestId,requestId);
  j.append({type:'resume'});
  assert.throws(open);
});
