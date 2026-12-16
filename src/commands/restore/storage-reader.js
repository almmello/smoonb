const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { openPromise } = require('yauzl');
const { safePath, readInventory, transferPool } = require('../backup/storage-export');
const { remapServiceUrls } = require('./dump');

const keyOf = o => o.bucket_id + '/' + o.name;

// Keep one byte of left context and enough lookahead for a full hostname.
// latin1 is a reversible byte mapping, including for malformed UTF-8 input.
function rewrite(source, target) {
  let carry = '', previous = '';
  const host = source + '.supabase.co';
  function consume(chunk, final) {
    const data = carry + chunk;
    let end = final ? data.length : Math.max(0, data.length - host.length - 1);
    // Do not split a possible match. The right boundary must also be known.
    const last = data.lastIndexOf(host, end);
    if (last >= 0 && last < end && last + host.length > end) end = last;
    carry = data.slice(end);
    if (!end) return;
    const right = data.slice(end, end + 1);
    const changed = remapServiceUrls(previous + data.slice(0, end) + right, source, target);
    const bytes = Buffer.from(changed.slice(previous.length, changed.length - right.length), 'latin1');
    previous = data[end - 1];
    return bytes;
  }
  return new Transform({
    transform(chunk, enc, cb) {
      try { cb(null, consume(chunk.toString('latin1'), false)); } catch (e) { cb(e); }
    },
    flush(cb) {
      try { cb(null, consume('', true)); } catch (e) { cb(e); }
    },
  });
}

async function inspect(zip, entry, object, filename, source, target) {
  const original = createHash('sha256'), result = createHash('sha256');
  let crc = 0, input = 0, size = 0;
  const meta = object.metadata || {};
  const textual = /^(text\/|application\/(json|javascript|xml))/.test(meta.mimetype || '') ||
    /\.(html?|css|js|json|txt|md|svg|xml)$/i.test(object.name);
  const inputStream = await zip.openReadStreamPromise(entry);
  const check = new Transform({
    transform(chunk, enc, cb) {
      input += chunk.length;
      if (input > entry.uncompressedSize) return cb(Error('Storage size mismatch'));
      crc = crc32(chunk, crc);
      original.update(chunk);
      cb(null, chunk);
    },
  });
  const measure = new Transform({
    transform(chunk, enc, cb) {
      size += chunk.length;
      result.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(inputStream, check, ...(source && target && textual ? [rewrite(source, target)] : []),
    measure, filename ? fs.createWriteStream(filename, { flags:'wx', mode:0o600 }) :
      new Writable({write(chunk, enc, cb) { cb(); }}));
  if (crc !== entry.crc32 || input !== entry.uncompressedSize) throw Error('Storage integrity mismatch');
  const digest = result.digest('hex');
  return {filename, size, digest, changedData:original.digest('hex') !== digest,
    mimetype:meta.mimetype || 'application/octet-stream', cacheControl:meta.cacheControl || 'max-age=3600'};
}

// Descriptors live only until the current window drains, including on failure.
// The map contains database rows, never ZIP entries or object payloads.
async function walk(plan, visitor, options) {
  const pending = new Map(plan.objects.map(o => [keyOf(o), o]));
  if (pending.size !== plan.objects.length) throw Error('Invalid Storage inventory');
  if (!plan.archive && !pending.size) return;
  const zip = await openPromise(plan.archive, {lazyEntries:true, autoClose:false, strictFileNames:true});
  const window = [];
  const prefix = plan.sourceProjectId + '/';
  const drain = () => transferPool(window.splice(0), ([entry, object], opts) =>
    visitor(object, (...args) => inspect(zip, entry, object, ...args), opts), options);
  try {
    for await (const e of zip.eachEntry()) {
      const directory = e.fileName.endsWith('/');
      const kind = (e.externalFileAttributes >>> 16) & 0xf000;
      if (e.isEncrypted() || (kind && kind !== (directory ? 0x4000 : 0x8000)) ||
          ![0,8].includes(e.compressionMethod) || !Number.isSafeInteger(e.uncompressedSize))
        throw Error('Unsupported Storage entry');
      if (directory) {
        safePath(e.fileName.slice(0,-1));
        if (e.uncompressedSize) throw Error('Invalid Storage directory');
        continue;
      }
      const name = safePath(e.fileName.startsWith(prefix) ? e.fileName.slice(prefix.length) : e.fileName);
      const object = pending.get(name);
      if (!object || (object.metadata?.size != null && Number(object.metadata.size) !== e.uncompressedSize))
        throw Error('Storage archive does not match database inventory');
      pending.delete(name);
      window.push([e, object]);
      if (window.length === 256) await drain();
    }
    if (pending.size) throw Error('Storage archive does not match database inventory');
    if (window.length) await drain();
  } finally { zip.close(); }
}

async function storagePlan(backupPath, backupFilePath) {
  const { buckets, objects } = await readInventory(backupFilePath);
  const { project_id:sourceProjectId } = JSON.parse(fs.readFileSync(path.join(backupPath,'backup-manifest.json'),'utf8'));
  const files = fs.readdirSync(backupPath).filter(f => f.endsWith('.storage.zip'));
  if (files.length > 1 || (objects.length && files.length !== 1))
    throw Error('Storage archive missing or ambiguous');
  const ids = new Set(buckets.map(b => b.id));
  if (ids.size !== buckets.length || buckets.some(b => !b.id || b.id !== b.name || /[/\\]/.test(b.id) ||
    ['.','..'].includes(b.id)) || objects.some(o => !ids.has(o.bucket_id) || !o.name))
    throw Error('Invalid Storage inventory');
  const plan = { buckets, objects, sourceProjectId, archive:files.length ? path.join(backupPath, files[0]) : null };
  await walk(plan, (o, read) => read());
  return plan;
}

module.exports = { storagePlan, walk, rewrite, keyOf };
