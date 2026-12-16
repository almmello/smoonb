const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const schema = require('./schema.json');
const { parseDatabaseUrl } = require('../commands/backup/utils');

class Failure extends Error {
  constructor(exit, code, fields = []) {
    super(code);
    this.exit = exit;
    this.fields = fields;
  }
}
function requireValid(ok, code, fields) {
  if (!ok) throw new Failure(2, code, fields);
}

// The schema is the single source of accepted properties, leaf values and defaults.
// Validate the cross-field dependency after defaults have been applied.
function normalize(rule, value, field = 'config') {
  if (rule.properties) {
    const input = value === undefined ? {} : value;
    requireValid(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_TYPE', [field]);
    requireValid(Object.keys(input).every(key => Object.hasOwn(rule.properties, key)), 'UNKNOWN_PROPERTY', [field]);
    for (const key of rule.required || []) requireValid(Object.hasOwn(input, key), 'REQUIRED', [key]);
    return Object.fromEntries(Object.entries(rule.properties).map(([key, sub]) =>
      [key, normalize(sub, input[key], field + '.' + key)]));
  }
  if (value === undefined) return rule.default;
  requireValid((!rule.type || typeof value === rule.type) &&
    (!rule.minLength || value.trim().length >= rule.minLength) &&
    (!rule.enum || rule.enum.includes(value)) &&
    (!Object.hasOwn(rule,'const') || value === rule.const), 'INVALID_VALUE', [field]);
  return value;
}
function configure(argv, env) {
  const [command, ...args] = argv;
  let values;
  try {
    const types = { 'non-interactive':'boolean', 'accept-terms':'boolean', config:'string',
      auth:'string', resume:'string', operation:'string', 'backup-id':'string', 'confirm-target':'string', report:'string', 'output-dir':'string' };
    const options = Object.fromEntries(Object.entries(types).map(([k,type]) => [k,{type}]));
    const result = parseArgs({ args, options, tokens:true });
    requireValid(new Set(result.tokens.map(t=>t.name)).size === result.tokens.length, 'DUPLICATE_ARGUMENT');
    values = result.values;
  } catch { throw new Failure(2, 'INVALID_ARGUMENTS'); }
  requireValid(values['non-interactive'], 'NON_INTERACTIVE_REQUIRED', ['--non-interactive']);
  const oidc = values.auth === 'github-oidc';
  requireValid(oidc || values.auth === undefined,'INVALID_AUTH',['--auth']);
  if (oidc) {
    requireValid(!env.SMOONB_LICENSE_KEY,'CONFLICTING_CREDENTIALS');
    requireValid(env.GITHUB_ACTIONS === 'true' && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN &&
      env.ACTIONS_ID_TOKEN_REQUEST_URL,'GITHUB_OIDC_REQUIRED');
  }
  const check = command === 'check';
  requireValid(check || values['accept-terms'], 'ACCEPT_TERMS_REQUIRED', ['--accept-terms']);
  requireValid(check || !Object.hasOwn(values,'operation'), 'CHECK_ONLY_OPTION', ['--operation']);
  const operation = check ? (values.operation ?? 'backup') : command;
  requireValid(['backup','restore'].includes(operation), 'INVALID_OPERATION');
  const restore = operation === 'restore';
  requireValid(restore || (values['backup-id'] === undefined && values['confirm-target'] === undefined), 'RESTORE_ONLY_OPTIONS');
  let raw = {configVersion:1};
  if (values.config !== undefined) {
    try { raw = JSON.parse(fs.readFileSync(values.config,'utf8').replace(/^\uFEFF/,'')); }
    catch { throw new Failure(2,'CONFIG_UNREADABLE'); }
  }
  const config = normalize(schema,raw);
  if (env.SMOONB_STORAGE_CONCURRENCY !== undefined) {
    requireValid(/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(env.SMOONB_STORAGE_CONCURRENCY),'INVALID_STORAGE_CONCURRENCY',['SMOONB_STORAGE_CONCURRENCY']);
  }
  const report = values.report ?? env.SMOONB_REPORT ?? config.output.report;
  const directory = values['output-dir'] ?? env.SMOONB_OUTPUT_DIR ?? config.output.directory;
  requireValid(['text','json'].includes(report) && directory.trim() && !directory.includes('\0'), 'INVALID_OUTPUT');
  requireValid(!config.backup.storage || config.backup.database, 'STORAGE_REQUIRES_DATABASE_INVENTORY');
  const components = restore ? config.restore.components : config.backup;
  requireValid(Object.values(components).some(Boolean),'NO_COMPONENTS');
  const backupId = values['backup-id'];
  const resume = values.resume;
  if (resume !== undefined) requireValid(restore && !check &&
    /^restore-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(resume),'INVALID_RESUME',['--resume']);
  if (restore) {
    requireValid(/^backup-[a-zA-Z0-9_-]+$/.test(backupId || ''),'INVALID_BACKUP_ID',['--backup-id']);
    requireValid(values['confirm-target'],'TARGET_CONFIRMATION_REQUIRED',['--confirm-target']);
  }
  return { command, oidc, operation, check, restore, config, components, backupId, resume, report,
    directory:path.resolve(directory), confirmTarget:values['confirm-target'] };
}

function credentials(plan, env) {
  const { components:c, restore } = plan;
  const needsDb = !!(c.database || c.databaseSeparated || c.databaseSettings || c.customRoles || c.migrations || c.storage);
  const needsApi = !!(c.auth || c.authSettings || c.edgeFunctions || c.realtime || c.realtimeSettings || (!restore && c.storage));
  const needsCli = !!(c.databaseSeparated || c.customRoles || c.migrations || c.edgeFunctions);
  const required = ['SUPABASE_PROJECT_ID'];
  if (!plan.check && !plan.oidc) required.push('SMOONB_LICENSE_KEY');
  if (plan.oidc && restore && !plan.check)
    requireValid(/^[a-f0-9]{64}$/.test(env.SMOONB_JOURNAL_KEY || ''),'JOURNAL_KEY_REQUIRED',['SMOONB_JOURNAL_KEY']);
  if (needsDb) required.push('SUPABASE_DB_URL','SUPABASE_POSTGRES_MAJOR');
  if (needsApi) required.push('SUPABASE_ACCESS_TOKEN');
  if (c.storage) required.push('SUPABASE_SERVICE_ROLE_KEY');
  const missing = required.filter(k => !env[k]?.trim());
  requireValid(!missing.length, 'MISSING_ENV', missing);
  const projectId = env.SUPABASE_PROJECT_ID;
  requireValid(/^[a-z0-9]{20}$/.test(projectId), 'INVALID_PROJECT_REF', ['SUPABASE_PROJECT_ID']);
  if (restore && plan.confirmTarget !== projectId) throw new Failure(6,'TARGET_CONFIRMATION_MISMATCH');
  const supabaseUrl = 'https://' + projectId + '.supabase.co';
  if (c.storage && env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/,'') !== supabaseUrl)
    throw new Failure(6,'API_PROJECT_MISMATCH');
  const postgresMajor = Number(env.SUPABASE_POSTGRES_MAJOR);
  let databaseUrl;
  if (needsDb) {
    requireValid([15,16,17].includes(postgresMajor),'UNSUPPORTED_POSTGRES_MAJOR',['SUPABASE_POSTGRES_MAJOR']);
    const db = parseDatabaseUrl(env.SUPABASE_DB_URL);
    requireValid(db?.password && db.username && db.port === '5432' && db.database === 'postgres','INVALID_SESSION_URL',['SUPABASE_DB_URL']);
    const direct = db.host === 'db.' + projectId + '.supabase.co' && !db.username.includes('.');
    const pool = db.host.endsWith('.pooler.supabase.com') && db.username.endsWith('.' + projectId);
    if (!direct && !pool) throw new Failure(6,'DATABASE_PROJECT_MISMATCH');
    const url = new URL(env.SUPABASE_DB_URL);
    requireValid(!url.hash && url.searchParams.getAll('sslmode').length <= 1 && [...url.searchParams.keys()].every(k=>k==='sslmode') &&
      ['require','verify-ca','verify-full'].includes(url.searchParams.get('sslmode') ?? 'require'), 'INVALID_DATABASE_OPTIONS');
    if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode','require');
    databaseUrl = url.href;
  }
  return { projectId, needsDb, needsApi, needsCli, databaseUrl, postgresMajor, supabaseUrl,
    accessToken:needsApi ? env.SUPABASE_ACCESS_TOKEN : undefined,
    supabaseServiceKey:c.storage ? env.SUPABASE_SERVICE_ROLE_KEY : undefined };
}
module.exports = { configure, credentials, Failure };
