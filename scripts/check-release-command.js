// Packing the development checkout directly would skip the locked runtime bundle.
// Release staging deliberately excludes this hook and all development scripts.
console.error('Use npm run pack:release, then npm publish ./smoonb-<version>.tgz. Direct checkout publishing skips the locked production bundle.');
process.exitCode = 1;
