const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { productionManifest, productionLock, parsePackOutput } = require('../scripts/release-package');
const source = require('../package.json');
const fullLock = require('../package-lock.json');

test('pack output supports npm 11 arrays and npm 12 named objects, rejecting ambiguous output', () => {
  const packed = {name:'smoonb',filename:'smoonb-1.0.16.tgz',files:[]};
  assert.deepEqual(parsePackOutput(JSON.stringify([packed]),'smoonb'),packed);
  assert.deepEqual(parsePackOutput(JSON.stringify({smoonb:packed}),'smoonb'),packed);
  assert.throws(()=>parsePackOutput(JSON.stringify([packed,packed]),'smoonb'),/Unexpected/);
  assert.throws(()=>parsePackOutput('{}','smoonb'),/Unexpected/);
});

test('release keeps installation hooks but removes development tooling and lifecycle commands', () => {
  const before = JSON.stringify(source);
  const manifest = productionManifest(source);
  assert.equal(manifest.devDependencies, undefined);
  assert.deepEqual(Object.keys(manifest.scripts).sort(), ['postinstall', 'preinstall']);
  assert.deepEqual(manifest.dependencies, source.dependencies);
  assert.deepEqual(manifest.bundleDependencies, Object.keys(source.dependencies));
  assert.equal(manifest.dependencies.supabase, '2.122.1');
  assert.equal(JSON.stringify(source), before);
});
test('production projection preserves versions and integrity without mutating the full development lock', () => {
  const before = JSON.stringify(fullLock);
  const projected = productionLock(fullLock, productionManifest(source));
  assert.equal(projected.packages[''].devDependencies, undefined);
  assert.equal(projected.packages['node_modules/eslint'], undefined);
  for (const [location, pkg] of Object.entries(projected.packages)) if (location) {
    assert.deepEqual(pkg, fullLock.packages[location]); assert.notEqual(pkg.dev, true);
  }
  assert.equal(projected.packages['node_modules/chalk'].version, fullLock.packages['node_modules/chalk'].version);
  assert.equal(JSON.stringify(fullLock), before);
});
test('inconsistent manifests, missing runtime nodes and extraneous lock entries fail packing', () => {
  assert.throws(() => productionLock(fullLock, { ...source, version: '0.0.0' }), /differ/);
  const incomplete = global.structuredClone(fullLock);
  delete incomplete.packages['node_modules/yazl'];
  assert.throws(() => productionLock(incomplete, productionManifest(source)), /missing/);
  const extraneous = global.structuredClone(fullLock);
  extraneous.packages['node_modules/yazl'].extraneous = true;
  assert.throws(() => productionLock(extraneous, productionManifest(source)), /Non-reproducible/);
});
test('shared optional production dependencies are retained and dev-only nodes are excluded', () => {
  const manifest = { name:'fixture',version:'1.0.0',dependencies:{a:'1.0.0'} };
  const locked = {version:'1.0.0',resolved:'https://registry.npmjs.org/fixture.tgz',integrity:'sha512-fixture'};
  const lock = {name:'fixture',version:'1.0.0',lockfileVersion:3,packages:{'':{...manifest,devDependencies:{tool:'1.0.0'}},'node_modules/a':{...locked,optionalDependencies:{shared:'1.0.0'}},'node_modules/shared':{...locked,devOptional:true},'node_modules/tool':{...locked,dev:true}}};
  const result = productionLock(lock, manifest);
  assert.ok(result.packages['node_modules/shared']); assert.equal(result.packages['node_modules/tool'], undefined);
});
test('direct checkout publishing and packing are guarded; release preparation does not swap checkout locks', () => {
  assert.equal(source.scripts.prepack, 'node scripts/check-release-command.js');
  assert.equal(source.scripts.prepublishOnly, source.scripts.prepack);
  const before = fs.readFileSync(path.join(__dirname, '../package-lock.json'));
  const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts/check-release-command.js')], { encoding:'utf8' });
  assert.equal(result.status, 1); assert.match(result.stderr, /pack:release/);
  assert.deepEqual(fs.readFileSync(path.join(__dirname, '../package-lock.json')), before);
});
