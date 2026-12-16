// Only platform-owned catalog entries are eligible for deferral. Never replay
// commands or copy Vault ciphertext. Unknown data remains a hard error.
const catalog = new Map([
  ['vault.secrets','REPROVISION_VAULT'],
  ['cron.job','REVIEW_DISABLED_SCHEDULES'],
  ['cron.job_run_details','ARCHIVE_CRON_HISTORY'],
]);
const internal = new Set(['auth.schema_migrations','realtime.schema_migrations','storage.migrations',
  '_realtime.schema_migrations','supabase_functions.migrations','storage_vectors.migrations',
  // Provider configuration is bound to this installation, including JWT and connection secrets.
  '_realtime.tenants','_realtime.extensions','_realtime.feature_flags']);
function classify(tables,managed,policy='strict') {
  const pending=[], preserved=[], blocked=new Set();
  for (const t of tables) {
    if (!t.lines.length) continue;
    if (!managed.has(t.schema)) {
      if (t.schema==='-' || t.schema.startsWith('pg_')) blocked.add('managed');
      continue;
    }
    const name=t.schema+'.'+t.name;
    if (t.schema==='auth' && t.name!=='schema_migrations') continue;
    if (name==='storage.buckets' || name==='storage.objects') continue;
    if (internal.has(name)) {
      preserved.push({resource:name,rows:t.lines.length,action:'PRESERVE_DESTINATION'});
      continue;
    }
    const action=catalog.get(name);
    if (!action || policy!=='defer-vault-cron') {
      blocked.add(t.schema);
      continue;
    }
    pending.push({resource:name,rows:t.lines.length,action});
  }
  if (blocked.size) {
    const fields=[...blocked].sort();
    throw Object.assign(Error('Backup has data requiring a dedicated migration ('+fields.join(', ')+')'),{
      code:'MANAGED_DATA_REQUIRES_MIGRATION',fields,
    });
  }
  return {pending,preserved};
}
function inventory(manifest,components,managed) {
  const captured=manifest.components;
  const resources={};
  for(const [name,key] of Object.entries({database:'database',storage:'storage',edgeFunctions:'edge_functions',
    authSettings:'auth_settings',databaseSettings:'database_settings',realtimeSettings:'realtime'})){
    resources[name]=components[name]?'VERIFY_ON_RESTORE':captured[key]?.success?'NOT_SELECTED':'NOT_CAPTURED';
  }
  if(captured.custom_roles?.success) resources.customRoles='REVIEW_ROLES_AND_GRANTS';
  if(captured.migrations?.success) resources.migrations='PRESERVE_FILES_NO_REPLAY';
  if(components.edgeFunctions) resources.functionSecrets='CHECK_PROVIDER_SECRETS';
  if(components.authSettings) resources.email='TEST_DELIVERY';
  return {...managed,resources};
}
module.exports={classify,inventory};
