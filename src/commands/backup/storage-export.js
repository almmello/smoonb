const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createInterface } = require('node:readline');
const { createGunzip } = require('node:zlib');
const { ZipFile } = require('yazl');
const { decodeCopy } = require('../restore/dump');

// These bound each request, not the number of objects, pages or directories.
const PAGE_SIZE = 1000;
const knownCodes = new Set(['http_error', 'network_error', 'request_timeout', 'invalid_response', 'listing_changed', 'unsafe_path', 'local_io_error', 'size_mismatch', 'archive_failed', 'inventory_invalid']);
function fault(code, status) { return Object.assign(new Error(code), { code, status }); }
function failure(error) {
  const status = Number(error?.status || error?.statusCode);
  return { code: knownCodes.has(error?.code) ? error.code : (status ? 'http_error' : 'local_io_error'), ...(status >= 100 && status <= 599 ? { status } : {}) };
}
function transient(error) {
  return ['network_error', 'request_timeout'].includes(error?.code) || [408, 429, 500, 502, 503, 504].includes(Number(error?.status || error?.statusCode));
}
async function retry(operation, { attempts = 4, sleep = ms => new Promise(r => setTimeout(r, ms)), onRetry = () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await operation(); } catch (error) {
      if (attempt >= attempts || !transient(error)) throw error;
      const delay = Math.min(30000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      onRetry({ attempt, delay, ...failure(error) });
      await sleep(delay);
    }
  }
}
async function request(operation, timeoutMs = 30000) {
  const controller = new global.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await operation(controller.signal); }
  catch (error) {
    if (controller.signal.aborted) throw fault('request_timeout');
    if (error instanceof TypeError || error?.code?.startsWith('UND_ERR') || ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT'].includes(error?.code)) throw fault('network_error');
    throw error;
  } finally { clearTimeout(timer); }
}
function safePath(name) {
  if (typeof name !== 'string' || /[\\\x00-\x1f\x7f]/.test(name) || name.split('/').some(p => ['', '.', '..'].includes(p))) throw fault('unsafe_path');
  return name;
}

// Iterative traversal avoids a call stack proportional to folder depth. Advance
// by the actual page length and request an empty page: servers may cap page size.
async function listObjects(client, bucket, { onProgress = () => {}, retryOptions, timeoutMs } = {}) {
  const files = new Map();
  const errors = [];
  const pending = [''];
  const visited = new Set();
  while (pending.length) {
    const folder = pending.pop();
    if (visited.has(folder)) continue;
    visited.add(folder);
    let offset = 0;
    const pageNames = new Set();
    try {
      for (;;) {
        const items = await retry(() => request(async signal => {
          const result = await client.storage.from(bucket).list(folder, { limit: PAGE_SIZE, offset, sortBy: { column: 'name', order: 'asc' } }, { signal });
          if (result.error) {
            const status = result.error.status || result.error.statusCode;
            throw fault(!status && result.error.name === 'StorageUnknownError' ? 'network_error' : 'http_error', status);
          }
          if (!Array.isArray(result.data)) throw fault('invalid_response');
          return result.data;
        }, timeoutMs), retryOptions);
        if (!items.length) break;
        for (const item of items) {
          if (!item || typeof item.name !== 'string' || item.name.includes('/') || !Object.hasOwn(item, 'id')) throw fault('invalid_response');
          const name = safePath(folder ? `${folder}/${item.name}` : item.name);
          // Overlapping/repeated pages can indicate mutation or a broken offset.
          // Fail visibly instead of spinning forever or silently deduplicating.
          const identity = `${item.id === null ? 'folder' : 'file'}:${item.name}`;
          if (pageNames.has(identity)) throw fault('listing_changed');
          pageNames.add(identity);
          if (item.id === null) pending.push(name);
          else files.set(name, { ...item, name });
        }
        offset += items.length;
        onProgress({ folder, files: files.size, offset });
      }
    } catch (error) { errors.push({ folder, offset, ...failure(error) }); }
  }
  return { files, errors };
}

// Read only storage COPY rows, streaming even a large compressed database dump.
async function readInventory(file) {
  const input = fs.createReadStream(file);
  const stream = file.endsWith('.gz') ? input.pipe(createGunzip()) : input;
  input.on('error', error => stream.destroy(error));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const objects = [];
  const buckets = [];
  let columns, target, finished = 0;
  try {
    for await (const line of lines) {
      if (!target) {
        const match = line.match(/^COPY (?:"storage"|storage)\.(?:"(objects|buckets)"|(objects|buckets)) \((.+)\) FROM stdin;$/);
        if (match) { target = (match[1] || match[2]) === 'objects' ? objects : buckets; columns = match[3].split(/,\s*/).map(c => c.replace(/^"|"$/g, '')); }
      } else if (line === '\\.') { target = null; finished++; }
      else {
        const values = line.split('\t');
        if (values.length !== columns.length) throw fault('inventory_invalid');
        const row = Object.fromEntries(columns.map((key, i) => [key, decodeCopy(values[i])]));
        if (target === objects) row.metadata = JSON.parse(row.metadata || '{}');
        target.push(row);
      }
    }
    if (target || finished !== 2) throw fault('inventory_invalid');
    return { objects, buckets };
  } catch { throw fault('inventory_invalid'); }
  finally { lines.close(); stream.destroy(); input.destroy(); }
}

function sameObject(a, b) {
  if (!a || !b) return false;
  for (const key of ['id', 'updated_at']) {
    if (a[key] != null && b[key] != null) {
      const av = key === 'updated_at' ? Date.parse(a[key]) : a[key];
      const bv = key === 'updated_at' ? Date.parse(b[key]) : b[key];
      if (av !== bv) return false;
    }
  }
  for (const key of ['size', 'eTag']) if (a.metadata?.[key] != null && b.metadata?.[key] != null && String(a.metadata[key]) !== String(b.metadata[key])) return false;
  return true;
}
function reconcile(objects, before, after, downloaded, downloadErrors) {
  const expected = new Map(objects.map(o => [o.name, o]));
  const missingFromListing = [...expected.keys()].filter(n => !before.files.has(n));
  const unexpected = [...new Set([...before.files.keys(), ...after.files.keys()])].filter(n => !expected.has(n));
  const missing = [...expected.keys()].filter(n => !downloaded.has(n));
  const changedSinceInventory = [...expected.keys()].filter(n => before.files.has(n) && !sameObject(expected.get(n), before.files.get(n)));
  const changedDuringExport = [...new Set([...before.files.keys(), ...after.files.keys()])].filter(n => !sameObject(before.files.get(n), after.files.get(n)));
  const listingErrors = [...before.errors.map(e => ({ phase: 'before', ...e })), ...after.errors.map(e => ({ phase: 'after', ...e }))];
  const success = expected.size === objects.length && ![missingFromListing, unexpected, missing, changedSinceInventory, changedDuringExport, listingErrors, downloadErrors].some(a => a.length);
  return { success, expectedFiles: expected.size, foundFiles: before.files.size, downloadedFiles: downloaded.size, missingFiles: missing.length, unexpectedFiles: unexpected.length,
    missing, missingFromListing, unexpected, changedSinceInventory, changedDuringExport, listingErrors, downloadErrors,
    consistency: success ? 'matched_inventory_and_two_listings' : listingErrors.length ? 'listing_failed_or_changed' : (changedSinceInventory.length || changedDuringExport.length || unexpected.length || missingFromListing.length) ? 'possible_source_changes_or_inventory_difference' : 'export_failed' };
}

// Download one response at a time, using an inactivity timeout, not a total-size
// or total-duration limit. Partials never become successful files.
async function downloadObject({ url, key, bucket, name, destination, fetchImpl = fetch, idleMs = 120000, retryOptions }) {
  safePath(bucket); safePath(name);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const partial = destination + '.part';
  return retry(async () => {
    const controller = new global.AbortController();
    let timer;
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), idleMs); };
    let networkReading = true;
    try {
      touch();
      const encoded = [bucket, ...name.split('/')].map(encodeURIComponent).join('/');
      const response = await fetchImpl(`${url.replace(/\/$/, '')}/storage/v1/object/${encoded}`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: controller.signal, redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw fault('http_error', response.status); }
      if (!response.body) throw fault('invalid_response');
      const hash = createHash('sha256');
      let bytes = 0;
      const meter = new Transform({ transform(chunk, encoding, cb) { touch(); bytes += chunk.length; hash.update(chunk); cb(null, chunk); } });
      await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(partial, { mode: 0o600 }), { signal: controller.signal });
      networkReading = false;
      clearTimeout(timer);
      await fsp.rename(partial, destination);
      return { bytes, sha256: hash.digest('hex') };
    } catch (error) {
      await fsp.unlink(partial).catch(e => { if (e.code !== 'ENOENT') throw fault('local_io_error'); });
      if (controller.signal.aborted) throw fault('request_timeout');
      if (networkReading && (error instanceof TypeError || ['ECONNRESET', 'ETIMEDOUT'].includes(error?.code) || error?.code?.startsWith('UND_ERR'))) throw fault('network_error');
      throw error;
    } finally { clearTimeout(timer); }
  }, retryOptions);
}

// File bytes are streamed one at a time. Only entry metadata grows with count.
async function writeArchive(destination, entries, { onProgress = () => {} } = {}) {
  const zip = new ZipFile();
  const partial = destination + '.part';
  zip.on('error', error => zip.outputStream.destroy(error));
  const output = fs.createWriteStream(partial, { flags: 'wx' });
  const writing = pipeline(zip.outputStream, output);
  writing.catch(() => {});
  const progress = setInterval(() => onProgress({ bytes: output.bytesWritten }), 2000);
  try {
    for (const entry of entries) {
      safePath(entry.name);
      zip.addReadStreamLazy(entry.name, { size: entry.bytes, mode: 0o100600 }, cb => cb(null, fs.createReadStream(entry.file)));
    }
    zip.end(); // ZIP64 is selected automatically for large sizes or entry counts.
    await writing;
    await fsp.rename(partial, destination);
  } catch {
    zip.outputStream.destroy();
    await writing.catch(() => {});
    // Keep the partial archive and all source files for diagnosis/recovery.
    throw fault('archive_failed');
  } finally { clearInterval(progress); }
}
function stagePath(root, bucket, name) { return path.join(root, createHash('sha256').update(bucket + '/' + name).digest('hex')); }

module.exports = { listObjects, readInventory, reconcile, downloadObject, writeArchive, stagePath, failure, fault, retry, request, safePath };
