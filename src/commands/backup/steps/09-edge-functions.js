const path = require('path');
const os = require('os');
const fs = require('fs').promises;
const { runSupabase } = require('../../../utils/supabaseCli');
const { management } = require('../../restore/management');
const { mergeSources, secretNames } = require('../../restore/function-files');
module.exports = async ({ projectId, accessToken, backupDir, nonInteractive = false }, { request = management, download = runSupabase } = {}) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'smoonb-functions-backup-'),
  );
  try {
    const functions = await request(
      { targetProjectId: projectId, targetAccessToken: accessToken },
      'functions',
    );
    await fs.mkdir(path.join(root, 'supabase'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'supabase', 'config.toml'),
      'project_id = "smoonb-backup"\n',
    );
    if (!Array.isArray(functions)) throw new Error('Invalid function inventory');
    const downloaded = [];
    const secrets = functions.length ? secretNames(await request(
      {targetProjectId:projectId,targetAccessToken:accessToken}, 'secrets',
    )) : [];
    for (const f of functions) {
      const name = f.slug || f.name;
      if (!name || name === '_shared' || downloaded.some(x=>x.slug===name) || !/^[-a-zA-Z0-9_]+$/.test(name) ||
          (nonInteractive && typeof f.verify_jwt !== 'boolean'))
        throw new Error('Invalid function slug');
      const sources = path.join(root,'supabase','functions');
      await fs.rm(sources,{recursive:true,force:true});
      await download(
        'supabase',
        [
          'functions',
          'download',
          name,
          '--project-ref',
          projectId,
          '--workdir',
          root,
          ...(nonInteractive ? ['--use-api', '--yes'] : []),
        ],
        {
          cwd: root,
          env: { ...process.env, SUPABASE_ACCESS_TOKEN: accessToken },
          stdio: 'pipe',
          timeout: 180000,
          windowsHide: true,
        },
      );
      const destination = path.join(backupDir, 'edge-functions', name);
      await mergeSources(path.join(sources,name),destination);
      if ((await fs.readdir(sources)).includes('_shared'))
        await mergeSources(path.join(sources,'_shared'),path.join(backupDir,'edge-functions','_shared'));
      const files = await fs.readdir(destination);
      if (!files.some(n=>/^index\.[cm]?[jt]s[x]?$/.test(n))) throw new Error('No function files downloaded');
      downloaded.push({
        name,
        slug: name,
        version: f.version,
        verify_jwt: f.verify_jwt,
        files,
      });
    }
    return {
      success: true,
      reason: 'success',
      functions: downloaded,
      required_secrets: secrets,
      functions_count: downloaded.length,
      success_count: downloaded.length,
      error_count: 0,
      method: 'cli-isolated',
    };
  } catch {
    return {
      success: false,
      reason: 'function_download_failed',
      functions: [],
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};
