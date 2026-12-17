const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

function productionManifest(source) {
  const manifest = JSON.parse(JSON.stringify(source));
  delete manifest.devDependencies;
  manifest.bundleDependencies = Object.keys(source.dependencies);
  manifest.scripts = Object.fromEntries(Object.entries(source.scripts || {}).filter(([name]) => ['preinstall', 'install', 'postinstall'].includes(name)));
  return manifest;
}

function resolveLocked(packages, from, name) {
  let directory = from;
  for (;;) {
    const candidate = directory ? `${directory}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!directory) return null;
    directory = path.posix.dirname(directory);
    if (directory === '.') directory = '';
  }
}

function parsePackOutput(text, name) {
  const value = JSON.parse(text);
  // npm 11 returns an array; npm 12 keys the result by package name.
  const packed = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value[name];
  if (!packed || packed.name !== name || !Array.isArray(packed.files) || typeof packed.filename !== 'string') throw Error('Unexpected npm pack JSON format');
  return packed;
}

function productionLock(source, manifest) {
  if (source.lockfileVersion !== 3 || !source.packages?.['']) throw Error('Expected a complete npm lockfile v3');
  const root = source.packages[''];
  if (source.name !== manifest.name || source.version !== manifest.version || root.version !== manifest.version || !isDeepStrictEqual(root.dependencies, manifest.dependencies)) throw Error('Manifest and development lock differ; update the lock before packing');
  const lock = JSON.parse(JSON.stringify(source));
  delete lock.dependencies;
  delete lock.packages[''].devDependencies;
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!location) continue;
    if (!location.startsWith('node_modules/') || location.includes('..') || location.includes('\\') || pkg.link || pkg.extraneous) throw Error('Non-reproducible dependency in development lock');
    if (pkg.dev === true) { delete lock.packages[location]; continue; }
    if (!pkg.version || !pkg.integrity || !pkg.resolved?.startsWith('https://')) throw Error('Production dependencies must have locked registry versions and integrity');
  }
  // Check closure, including shared and optional production dependencies. Do not
  // remove a dependency just because development tools also use it.
  const reachable = new Set(['']);
  const queue = [''];
  while (queue.length) {
    const location = queue.pop();
    const pkg = lock.packages[location];
    for (const [name, optional] of [
      ...Object.keys(pkg.dependencies || {}).map(n => [n, false]),
      ...Object.keys(pkg.optionalDependencies || {}).map(n => [n, true]),
      ...Object.keys(pkg.peerDependencies || {}).map(n => [n, !!pkg.peerDependenciesMeta?.[n]?.optional]),
    ]) {
      const dependency = resolveLocked(lock.packages, location, name);
      if (!dependency) {
        if (optional || Object.hasOwn(pkg.optionalDependencies || {}, name)) continue;
        throw Error('Production lock is missing a required dependency');
      }
      if (!reachable.has(dependency)) { reachable.add(dependency); queue.push(dependency); }
    }
  }
  for (const location of Object.keys(lock.packages)) if (!reachable.has(location)) throw Error('Production lock contains an unreachable dependency');
  return lock;
}

function runNpm(args, cwd, options = {}) {
  // npm run supplies npm_execpath; invoking it via Node avoids shell interpolation
  // and Windows .cmd quoting. The release tools are intentionally npm scripts.
  const npm = process.env.npm_execpath;
  if (!npm || !/npm-cli\.js$/i.test(npm)) throw Error('Run this tool with npm run');
  const result = spawnSync(process.execPath, [npm, ...args], { cwd, encoding: 'utf8', windowsHide: true, shell: false, timeout: 600000, maxBuffer: 32 * 1024 * 1024, ...options });
  return result;
}
async function removeFixture(directory, parent) {
  if (path.dirname(path.resolve(directory)) !== path.resolve(parent) || !path.basename(directory).startsWith('smoonb-')) throw Error('Unsafe temporary cleanup');
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
async function copyReleaseFile(root, stage, relative) {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw Error('Unsafe release file path');
  const from = path.join(root, relative);
  const to = path.join(stage, relative);
  const stat = await fs.lstat(from);
  if (stat.isSymbolicLink()) throw Error('Release files must not be symlinks');
  if (stat.isDirectory()) {
    await fs.mkdir(to, { recursive: true });
    for (const name of await fs.readdir(from)) await copyReleaseFile(root, stage, path.join(relative, name));
  } else if (stat.isFile()) {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(from, to);
  } else throw Error('Unsupported release file');
}
async function packRelease({ root = path.resolve(__dirname, '..'), destination = root } = {}) {
  const source = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const fullLock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const manifest = productionManifest(source);
  const lock = productionLock(fullLock, manifest);
  // Keep OS-specific binaries outside the portable JS bundle. Exact optional
  // dependencies at the package root let npm select the consumer's platform,
  // even when it no longer honors published shrinkwrap files (npm 12+).
  manifest.optionalDependencies = { ...manifest.optionalDependencies, ...lock.packages['node_modules/supabase'].optionalDependencies };
  lock.packages[''].optionalDependencies = manifest.optionalDependencies;
  for (const [location, pkg] of Object.entries(lock.packages)) if (pkg.os || pkg.cpu) {
    const name = location.split('node_modules/').at(-1);
    if (!pkg.optional || manifest.optionalDependencies[name] !== pkg.version || Object.keys(pkg.dependencies || {}).length) throw Error('Unsupported platform dependency; review portable bundle before release');
  }
  const temporaryRoot = os.tmpdir();
  const stage = await fs.mkdtemp(path.join(temporaryRoot, 'smoonb-release-'));
  try {
    for (const name of manifest.files) {
      if (name === 'runtime-lock.json') continue;
      await copyReleaseFile(root, stage, name);
    }
    await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    // Audit inventory has a non-reserved name: npm 12 omits shrinkwrap from pack.
    await fs.writeFile(path.join(stage, 'runtime-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    const installation = runNpm(['ci', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
    if (installation.error || installation.status !== 0) throw Error('Locked production installation failed in release staging');
    // Production modules must match the source lock before npm bundles them.
    for (const [location, pkg] of Object.entries(lock.packages)) if (location && !pkg.optional) {
      const installed = JSON.parse(await fs.readFile(path.join(stage, location, 'package.json'), 'utf8'));
      if (installed.version !== pkg.version) throw Error('Staged dependency version differs from the lock');
    }
    const result = runNpm(['pack', '--json', '--pack-destination', stage], stage);
    if (result.error || result.status !== 0) throw Error('npm pack failed in the isolated release directory');
    const packed = parsePackOutput(result.stdout, manifest.name);
    if (packed.filename !== `${manifest.name}-${manifest.version}.tgz`) throw Error('Unexpected package filename');
    await fs.mkdir(destination, { recursive: true });
    const artifact = path.join(destination, packed.filename);
    await fs.copyFile(path.join(stage, packed.filename), artifact);
    return { artifact, version: manifest.version, shasum: packed.shasum, integrity: packed.integrity, productionDependencies: Object.keys(lock.packages).length - 1, excludedDevelopmentDependencies: Object.values(fullLock.packages).filter(p => p.dev === true).length, files: packed.files.map(f => f.path) };
  } finally { await removeFixture(stage, temporaryRoot); }
}
if (require.main === module) packRelease().then(({files, ...result}) => console.log(JSON.stringify({...result, fileCount: files.length}, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { productionManifest, productionLock, packRelease, runNpm, removeFixture, resolveLocked, parsePackOutput };
