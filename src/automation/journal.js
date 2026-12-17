const fs = require('node:fs');
const path = require('node:path');
const {createHmac, randomUUID} = require('node:crypto');
const {Failure} = require('./config');

// A journal belongs to one immutable plan and one target. Records are chained,
// so missing, reordered or altered receipts fail closed. No secret is stored.
function openJournal(plan, context, selected, licenseKey) {
  const id = plan.resume || plan.restoreId || 'restore-'+randomUUID();
  const dir = path.join(plan.directory,id);
  const file = path.join(dir,'journal.jsonl');
  const sign = data => createHmac('sha256',licenseKey).update(data).digest('hex');
  let head = sign(JSON.stringify(['smoonb.resume.v1',id,context.projectId,plan.backupId,
    selected.manifest,plan.config.restore,require('../../package.json').version]));
  const done = {}, buckets = new Map(), objects = new Map();
  let last;
  function accept(event) {
    if (event.type==='done') done[event.name]=event.result;
    if (event.type==='bucket') buckets.set(event.key,event.receipt);
    if (event.type==='object') objects.set(event.key,event.receipt);
    last = event;
  }
  function append(event) {
    const mac = sign(head + JSON.stringify(event));
    fs.appendFileSync(file,JSON.stringify({event,mac})+'\n',{mode:0o600,flush:true});
    head=mac;
    accept(event);
  }
  if (!plan.resume) {
    fs.mkdirSync(dir,{mode:0o700});
    append({type:'started'});
  } else {
    try {
      if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile() || fs.lstatSync(file).nlink!==1) throw Error();
      for (const line of fs.readFileSync(file,'utf8').trimEnd().split('\n')) {
        const {event,mac}=JSON.parse(line);
        if (mac!==sign(head+JSON.stringify(event))) throw Error();
        head=mac;
        accept(event);
      }
      if (last?.type!=='failed') throw Error();
      if (plan.oidc) {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(last.requestId || '')) throw Error();
        plan.previousRequestId=last.requestId;
      }
    } catch { throw new Failure(6,'INVALID_RESUME_STATE'); }
  }
  return {id,dir,done,buckets,objects,append,resuming:!!plan.resume};
}
module.exports = {openJournal};
