const fs = require('node:fs/promises');
const path = require('node:path');
const {RestoreError} = require('./diagnostic');

// Downloads are separate deployment snapshots. Never silently pick one version
// of a shared module when two deployments contain different bytes.
async function mergeSources(from,to) {
  if (!(await fs.lstat(from)).isDirectory()) throw new Error('Invalid function directory');
  await fs.mkdir(to,{recursive:true});
  for (const entry of await fs.readdir(from,{withFileTypes:true})) {
    const source=path.join(from,entry.name), dest=path.join(to,entry.name);
    if (entry.isDirectory()) await mergeSources(source,dest);
    else if (entry.isFile()) {
      try { await fs.copyFile(source,dest,fs.constants.COPYFILE_EXCL); }
      catch (e) {
        if (e.code!=='EEXIST' || !(await fs.readFile(source)).equals(await fs.readFile(dest)))
          throw new Error('Incompatible function files');
      }
    } else throw new Error('Unsupported function entry');
  }
}

function secretNames(list) {
  if (!Array.isArray(list) || list.some(x=>typeof x?.name!=='string' || !x.name))
    throw new RestoreError('INVALID_FUNCTION_SECRET_INVENTORY');
  return [...new Set(list.map(x=>x.name).filter(n=>!n.startsWith('SUPABASE_')))].sort();
}
async function checkSecrets(inventory,target,request) {
  const required=inventory?.required_secrets;
  if (required===undefined) return; // legacy inventories are flagged in the plan
  if (!Array.isArray(required) || required.some(n=>typeof n!=='string'||!n))
    throw new RestoreError('INVALID_FUNCTION_SECRET_INVENTORY');
  if (required.length) {
    const available=new Set(secretNames(await request(target,'secrets')));
    if (required.some(n=>!available.has(n))) throw new RestoreError('FUNCTION_SECRETS_REQUIRED');
  }
}
module.exports={mergeSources,secretNames,checkSecrets};
