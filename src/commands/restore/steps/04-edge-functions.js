const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { runSupabase } = require('../../../utils/supabaseCli');
const { management } = require('../management');
const { copyDirectoryRecursive } = require('../utils');
function fingerprint(data) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify(data.map(f=>
    [f.slug,f.id,f.version,f.updated_at,f.verify_jwt,f.status,f.source_sha256]).sort())).digest('hex');
}
module.exports = async (
  { backupPath, targetProject, functionInventory, requireEmptyTarget = false },
  { deploy = runSupabase, request = management } = {},
) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smoonb-functions-'));
  try {
    const source = path.join(backupPath, 'edge-functions');
    if (requireEmptyTarget) {
      const existing = await request(targetProject, 'functions');
      if (!Array.isArray(existing) || existing.length)
        throw new Error('Functions changed since preflight. Refusing to overwrite deployments.');
    }
    const entries = await fs.readdir(source, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT' && functionInventory?.success === true &&
          functionInventory.functions_count === 0 && Array.isArray(functionInventory.functions) &&
          !functionInventory.functions.length) return [];
      throw error;
    });
    const names = entries
      .filter((e) => e.isDirectory() && e.name !== '_shared')
      .map((e) => e.name);
    if (functionInventory && (!Array.isArray(functionInventory.functions) ||
        functionInventory.functions.length!==names.length ||
        names.some(n=>!functionInventory.functions.some(f=>f.slug===n))))
      throw new Error('Incomplete function inventory');
    if (!names.length)
      return {
        success: true,
        verified: true,
        functions_count: 0,
        success_count: 0,
      };
    if (names.some((n) => !/^[-a-zA-Z0-9_]+$/.test(n)))
      throw new Error('Invalid function slug in backup');
    await copyDirectoryRecursive(
      source,
      path.join(root, 'supabase', 'functions'),
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(backupPath, 'backup-manifest.json'), 'utf8'),
    );
    const metadata = manifest.components?.edge_functions?.functions || [];
    await require('../function-files').checkSecrets(manifest.components?.edge_functions,targetProject,request);
    for (const n of names) {
      const files=await fs.readdir(path.join(source,n),{withFileTypes:true});
      if (!files.some(f=>f.isFile() && /^index\.[cm]?[jt]sx?$/.test(f.name)))
        throw new Error('Function entry point missing');
    }
    const settings = names.map((name) => ({
      name,
      verify_jwt:
        metadata.find((f) => (f.slug || f.name) === name)?.verify_jwt ?? true,
    }));
    await fs.writeFile(
      path.join(root, 'supabase', 'config.toml'),
      `project_id = "smoonb-restore"\n` +
        settings
          .map((f) => `[functions.${f.name}]\nverify_jwt = ${f.verify_jwt}\n`)
          .join('\n'),
    );
    for (const f of settings) {
      const args = [
        'functions',
        'deploy',
        f.name,
        '--project-ref',
        targetProject.targetProjectId,
        '--workdir',
        root,
        '--use-api',
      ];
      if (!f.verify_jwt) args.push('--no-verify-jwt');
      try {
        deploy('supabase', args, {
          cwd: root,
          env: {
            ...process.env,
            SUPABASE_ACCESS_TOKEN: targetProject.targetAccessToken,
          },
          stdio: 'pipe',
          timeout: 180000,
          windowsHide: true,
        });
      } catch {
        throw new Error(`Edge Function deployment failed: ${f.name}`);
      }
    }
    const remote = await request(targetProject, 'functions');
    for (const f of settings)
      if (
        !remote.some(
          (r) =>
            r.slug === f.name &&
            r.status === 'ACTIVE' &&
            r.verify_jwt === f.verify_jwt,
        )
      )
        throw new Error(`Edge Function verification failed: ${f.name}`);
    return {
      success: true,
      verified: true,
      functions_count: names.length,
      success_count: names.length,
      fingerprint: fingerprint(remote),
      local_sources_preserved: true,
    };
  } finally {
    // Only the directory freshly allocated by mkdtemp is removed.
    await fs.rm(root, { recursive: true, force: true });
  }
};

module.exports.fingerprint = fingerprint;
