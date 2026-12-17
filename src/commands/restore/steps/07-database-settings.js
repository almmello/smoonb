const fs = require('fs');
const path = require('path');
const { runSql, ident, literal } = require('../pg');
const { RestoreError } = require('../diagnostic');

// PostgreSQL parses its own list syntax, including quoted commas, doubled
// quotes and the empty search path. Never splice the list into SQL.
const lists = new Set(['search_path', 'temp_tablespaces', 'session_preload_libraries',
  'local_preload_libraries', 'shared_preload_libraries', 'log_destination',
  'unix_socket_directories', 'synchronous_standby_names', 'pgaudit.log']);
function setting(scope, name, value) {
  if (!/^[a-zA-Z_][a-zA-Z_0-9.]*$/.test(name) || typeof value !== 'string' ||
      /[\0\r\n]/.test(value)) throw new RestoreError('INVALID_SETTING');
  const prefix = `ALTER ${scope} SET ${ident(name)}`;
  if (!lists.has(name.toLowerCase())) return prefix + ' TO ' + literal(value) + ';';
  return [
    'SELECT pg_catalog.set_config(' + literal(name) + ', ' + literal(value) + ', true);',
    prefix + ' FROM CURRENT;',
    'RESET ' + ident(name) + ';',
  ].join('\n');
}
module.exports = async ({ backupPath, targetProject, postgresMajor = 17 }) => {
  const file = fs
    .readdirSync(backupPath)
    .find((f) => f.startsWith('database-settings-') && f.endsWith('.json'));
  if (!file) throw new Error('Database settings missing from backup');
  const data = JSON.parse(fs.readFileSync(path.join(backupPath, file), 'utf8'));
  const settings = data.database_settings || data;
  const query = async (sql) =>
    JSON.parse(
      await runSql(targetProject.targetDatabaseUrl, sql, { postgresMajor }),
    );
  const actual = await query(
    "SELECT json_build_object('settings',(SELECT json_object_agg(name,setting) FROM pg_settings),'roles',(SELECT json_object_agg(rolname,rolconfig) FROM pg_roles),'extensions',(SELECT json_object_agg(extname,extversion) FROM pg_extension));",
  );
  const commands = [],
    pending = [];
  for (const ext of settings.extensions || []) {
    if (!actual.extensions[ext.name])
      commands.push(
        `CREATE EXTENSION IF NOT EXISTS ${ident(ext.name)} WITH SCHEMA ${ident(ext.schema)};`,
      );
  }
  for (const item of settings.postgres_settings || []) {
    if (actual.settings[item.name] === item.setting) continue;
    if (!['user', 'superuser'].includes(item.context)) {
      pending.push(item.name);
      continue;
    }
    const value =
      item.unit && Number(item.setting) >= 0
        ? `${Number(item.setting) * (item.unit === '8kB' ? 8 : 1)}${item.unit === '8kB' ? 'kB' : item.unit}`
        : item.setting;
    commands.push(setting('DATABASE ' + ident(new URL(targetProject.targetDatabaseUrl).pathname.slice(1) || 'postgres'), item.name, value));
  }
  for (const role of [
    ...(settings.role_configurations || []),
    ...(settings.pgaudit_configurations || []),
  ]) {
    for (const config of role.config || []) {
      if ((actual.roles[role.role] || []).includes(config)) continue;
      const eq = config.indexOf('=');
      if (eq < 1) throw new RestoreError('INVALID_SETTING');
      commands.push(setting('ROLE ' + ident(role.role), config.slice(0, eq), config.slice(eq + 1)));
    }
  }
  if (pending.length) throw new RestoreError('PLATFORM_SETTINGS_INCOMPATIBLE');
  if (commands.length)
    await runSql(
      targetProject.targetDatabaseUrl,
      'BEGIN;\nSET LOCAL standard_conforming_strings = on;\n' + commands.join('\n') + '\nCOMMIT;',
      { postgresMajor },
    );
  const after = await query(
    "SELECT json_build_object('settings',(SELECT json_object_agg(name,setting) FROM pg_settings),'roles',(SELECT json_object_agg(rolname,rolconfig) FROM pg_roles),'extensions',(SELECT json_object_agg(extname,extversion) FROM pg_extension));",
  );
  const differences = (settings.postgres_settings || [])
    .filter((s) => after.settings[s.name] !== s.setting)
    .map((s) => s.name);
  for (const role of [...(settings.role_configurations || []), ...(settings.pgaudit_configurations || [])])
    if (
      (role.config || []).some(
        (c) => !(after.roles[role.role] || []).includes(c),
      )
    )
      differences.push(`role:${role.role}`);
  for (const ext of settings.extensions || [])
    if (!after.extensions[ext.name]) differences.push(`extension:${ext.name}`);
  if (differences.length) throw new RestoreError(
    differences.some(d => d.startsWith('role:')) ? 'ROLE_SETTINGS_MISMATCH' : 'DATABASE_SETTINGS_MISMATCH',
  );
  return {
    success: true,
    verified: true,
    extensions_count: (settings.extensions || []).length,
    settings_count: (settings.postgres_settings || []).length,
  };
};
