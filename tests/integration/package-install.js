// Test the distributed tarball as a dependency, never the development checkout.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { packRelease, productionLock, productionManifest, runNpm, removeFixture } = require('../../scripts/release-package');

const root = path.resolve(__dirname, '../..');
function checkedNpm(args, cwd) {
  const result = runNpm(args, cwd);
  if (result.error || result.status !== 0) throw Error(`npm ${args[0]} failed (exit ${result.status}; ${result.error?.code || 'see isolated log'})`);
  return result;
}
async function install(spec, cwd, scripts, expectHooks = scripts) {
  const result = runNpm(['install', '--save-exact', '--no-audit', '--no-fund', '--foreground-scripts', `--ignore-scripts=${!scripts}`, spec], cwd);
  await fs.writeFile(path.join(cwd, 'install.log'), result.stdout + '\n' + result.stderr);
  if (result.error || result.status !== 0) throw Error(`Isolated install failed (exit ${result.status}); log: ${path.join(cwd, 'install.log')}`);
  assert.doesNotMatch(result.stderr, /ERESOLVE|EBADENGINE/);
  if (expectHooks) {
    assert.match(result.stdout + result.stderr, /smoonb@[^\s]+ preinstall/);
    assert.match(result.stdout + result.stderr, /smoonb@[^\s]+ postinstall/);
  }
  if (scripts && !expectHooks) assert.match(result.stderr, /install scripts blocked/);
}
async function inspect(cwd, expectedLock, version) {
  const installed = path.join(cwd, 'node_modules/smoonb');
  const pkg = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(pkg.version, version);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['postinstall', 'preinstall']);
  const actualLock = JSON.parse(await fs.readFile(path.join(installed, 'runtime-lock.json'), 'utf8'));
  assert.deepEqual(actualLock, expectedLock);
  const tree = JSON.parse(checkedNpm(['ls', '--all', '--json'], cwd).stdout);
  assert.deepEqual(tree.problems || [], []);
  const consumerLock = JSON.parse(await fs.readFile(path.join(cwd, 'package-lock.json'), 'utf8'));
  const allowed = new Set(Object.entries(expectedLock.packages).filter(([location]) => location).map(([location, pkg]) => `${location.split('node_modules/').at(-1)}@${pkg.version}`));
  for (const [location, entry] of Object.entries(consumerLock.packages)) {
    if (!location || location === 'node_modules/smoonb') continue;
    assert.equal(entry.extraneous, undefined, `Extraneous dependency at ${location}`);
    const name = location.split('node_modules/').at(-1);
    assert.ok(allowed.has(`${name}@${entry.version}`), `Unexpected package/version: ${name}@${entry.version}`);
  }
  const fromPackage = createRequire(path.join(installed, 'package.json'));
  assert.throws(() => fromPackage.resolve('eslint/package.json'), { code: 'MODULE_NOT_FOUND' });
  for (const name of Object.keys(pkg.dependencies)) assert.ok(fromPackage.resolve(name === 'supabase' ? 'supabase/package.json' : name));
  for (const file of ['./src/commands/backup/index.js', './src/commands/backup/storage-export.js', './src/commands/backup/steps/07-storage.js', './src/commands/restore/index.js']) assert.ok(fromPackage(file));
  const cli = spawnSync(process.execPath, [path.join(installed, 'bin/smoonb.js'), '--version'], { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(cli.status, 0); assert.equal(cli.stdout.trim(), version);
  const check = spawnSync(process.execPath, [path.join(installed,'bin/smoonb.js'), 'check', '--non-interactive',
    '--config',path.join(installed,'docs/automation/en.json')], {
    cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:60000,
    env:{...process.env, SUPABASE_PROJECT_ID:'',SUPABASE_DB_URL:'',SUPABASE_ACCESS_TOKEN:''},
  });
  assert.equal(check.status,2);
  assert.equal(JSON.parse(check.stdout).errors[0].code,'MISSING_ENV');
  assert.equal(check.stderr,'');
  const supabasePkg = fromPackage('supabase/package.json');
  assert.equal(supabasePkg.version, '2.122.1');
  const { runSupabase } = fromPackage('./src/utils/supabaseCli');
  // Empty PATH proves that runtime resolves the packaged CLI, not a global CLI.
  const cliVersion = runSupabase('ignored-global-command', ['--version'], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: '', Path: '', SUPABASE_ACCESS_TOKEN: '' } });
  assert.equal(cliVersion.trim(), '2.122.1');
  return { version, lockedConsumerPackages: Object.keys(consumerLock.packages).length - 2, extraneous: 0, eslintInstalled: false, supabaseVersion: cliVersion.trim(), storageModulesLoaded: true };
}

(async () => {
  const temporaryRoot = os.tmpdir();
  const fixture = await fs.mkdtemp(path.join(temporaryRoot, 'smoonb-package-test-'));
  const source = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const beforeLock = await fs.readFile(path.join(root, 'package-lock.json'));
  const expectedLock = productionLock(JSON.parse(beforeLock), productionManifest(source));
  expectedLock.packages[''].optionalDependencies = { ...source.optionalDependencies, ...expectedLock.packages['node_modules/supabase'].optionalDependencies };
  let passed = false;
  try {
    const packed = await packRelease({ root, destination: fixture });
    assert.deepEqual(await fs.readFile(path.join(root, 'package-lock.json')), beforeLock);
    assert.ok(packed.files.includes('runtime-lock.json'));
    assert.ok(packed.files.includes('src/automation/oidc.js'));
    assert.ok(!packed.files.includes('npm-shrinkwrap.json'));
    assert.ok(packed.files.includes('src/commands/backup/storage-export.js'));
    assert.ok(packed.files.every(f => !/^(tests|scripts|backups)\//.test(f) && !/(^|\/)\.env/.test(f)));
    assert.ok(packed.files.some(f => f.startsWith('node_modules/yazl/')));
    assert.ok(packed.files.every(f => !f.startsWith('node_modules/eslint/')));
    assert.ok(packed.files.every(f => !/node_modules\/@supabase\/cli-/.test(f)), 'Do not bundle native binaries from the build host');
    const npmMajor = Number(checkedNpm(['--version'], root).stdout.trim().split('.')[0]);
    const scenarios = npmMajor >= 12 ? ['default-policy', 'clean', 'upgrade'] : ['clean', 'upgrade'];
    for (const scenario of scenarios) {
      const consumer = path.join(fixture, scenario);
      await fs.mkdir(consumer);
      // npm 12 matches local tarball permissions by exact source path, not by
      // the name/version inside it. Permission exists only in this temp fixture.
      const allowScripts = scenario === 'default-policy' ? {} : { [`file:${packed.artifact.replace(/\\/g, '/')}`]: true };
      await fs.writeFile(path.join(consumer, 'package.json'), JSON.stringify({ name: `smoonb-${scenario}-test`, version: '1.0.0', private: true, allowScripts }));
      if (scenario === 'upgrade') {
        console.log('Installing published 1.1.2 before upgrade...');
        await install('smoonb@1.1.2', consumer, false);
        const baselineDevToolsPresent = await fs.stat(path.join(consumer, 'node_modules/smoonb/node_modules/eslint/package.json')).then(() => true, () => false);
        assert.equal(baselineDevToolsPresent,false);
        console.log(JSON.stringify({ baselineVersion:'1.1.2', baselineDevToolsPresent }));
      }
      console.log(`Installing packed release (${scenario}, ignore-scripts=false)...`);
      await install(packed.artifact, consumer, true, scenario !== 'default-policy');
      const result = await inspect(consumer, expectedLock, packed.version);
      console.log(JSON.stringify({ scenario, ...result }));
      // Check npm ci is also reproducible in the consuming project.
      if (scenario === 'clean') {
        checkedNpm(['ci', '--ignore-scripts=false', '--no-audit', '--no-fund'], consumer);
        await inspect(consumer, expectedLock, packed.version);
        console.log('Consumer npm ci replay passed.');
      }
    }
    assert.ok(createRequire(path.join(root, 'package.json')).resolve('eslint/package.json'));
    assert.deepEqual(await fs.readFile(path.join(root, 'package-lock.json')), beforeLock);
    passed = true;
  } finally {
    if (passed) await removeFixture(fixture, temporaryRoot);
    else console.error(`Isolated diagnostic files retained at: ${fixture}`);
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
