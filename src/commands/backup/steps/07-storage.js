const path = require('node:path');
const fs = require('node:fs/promises');
const { createClient } = require('@supabase/supabase-js');
const { ensureDir, writeJson } = require('../../../utils/fsx');
const { confirm } = require('../../../utils/prompt');
const { t } = require('../../../i18n');
const helpers = require('../storage-export');

module.exports = async ({ projectId, accessToken, backupDir, supabaseUrl, supabaseServiceKey, nonInteractive }, dependencies = {}) => {
  const h = { ...helpers, ...dependencies };
  const getT = global.smoonbI18n?.t || t;
  const storageDir = path.join(backupDir, 'storage');
  const tempDir = path.join(backupDir, 'storage_temp');
  const processed = [];
  const archiveEntries = [];
  const result = { success: false, buckets: processed, totalFiles: 0, tempDirCleaned: false, verification: 'storage-verification.json' };
  // Full paths and hashes live in the sidecar; the manifest keeps readable counts.
  const verification = { version: 1, consistencyNote: 'Database and Storage are not an atomic snapshot. Differences may be concurrent changes; they are never silently accepted.', buckets: [] };
  try {
    h.safePath(projectId);
    await ensureDir(storageDir);
    await ensureDir(tempDir);
    if (!supabaseUrl || !supabaseServiceKey) throw h.fault('invalid_response');
    const dumpFile = (await fs.readdir(backupDir)).find(f => /\.backup(?:\.gz)?$/.test(f));
    if (!dumpFile) throw h.fault('inventory_invalid');
    const inventory = await h.readInventory(path.join(backupDir, dumpFile));
    const buckets = await h.retry(() => h.request(async signal => {
      const response = await (dependencies.fetch || fetch)(`https://api.supabase.com/v1/projects/${encodeURIComponent(projectId)}/storage/buckets`, { headers: { Authorization: `Bearer ${accessToken}` }, signal, redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw h.httpFault(response.status, response.headers); }
      const value = await response.json();
      if (!Array.isArray(value)) throw h.fault('invalid_response');
      return value;
    }));
    const remoteBuckets = new Map(buckets.map(b => [b.id, b]));
    const expectedBuckets = new Map(inventory.buckets.map(b => [b.id, b]));
    const grouped = new Map();
    for (const object of inventory.objects) {
      if (!expectedBuckets.has(object.bucket_id)) throw h.fault('inventory_invalid');
      if (!grouped.has(object.bucket_id)) grouped.set(object.bucket_id, []);
      grouped.get(object.bucket_id).push(object);
    }
    result.bucketDifferences = {
      missing: [...expectedBuckets.keys()].filter(id => !remoteBuckets.has(id)),
      unexpected: [...remoteBuckets.keys()].filter(id => !expectedBuckets.has(id)),
    };
    const client = dependencies.client || createClient(supabaseUrl, supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false },
      // The SDK turns non-2xx responses into StorageApiError without headers.
      global: { fetch:async (url,init) => {
        const response = await fetch(url,{...init,redirect:'error'});
        if (!response.ok && response.headers.has('retry-after')) {
          await response.body?.cancel();
          throw h.httpFault(response.status,response.headers);
        }
        return response;
      } },
    });
    for (const id of new Set([...expectedBuckets.keys(), ...remoteBuckets.keys()])) {
      const report = { name: id, success: false, expectedFiles: grouped.get(id)?.length || 0, foundFiles: 0, downloadedFiles: 0, missingFiles: grouped.get(id)?.length || 0 };
      processed.push(report);
      try {
        h.safePath(id);
        const objects = grouped.get(id) || [];
        const bucket = remoteBuckets.get(id) || expectedBuckets.get(id);
        await writeJson(path.join(storageDir, `${id}.json`), { ...bucket, objects });
        console.log(getT('backup.storage.processing', { bucket: id, expected: objects.length }));
        const onProgress = ({ files }) => { process.stdout.write(`\r${getT('backup.storage.listed', { bucket: id, count: files })}   `); };
        const before = await h.listObjects(client, id, { onProgress });
        process.stdout.write('\n');
        report.foundFiles = before.files.size;
        const downloaded = new Map();
        const downloadErrors = [];
        // Recover known inventory objects even when a listing page failed.
        const names = new Set([...objects.map(o => o.name), ...before.files.keys()]);
        const expected = new Map(objects.map(o => [o.name, o]));
        const expectedBytes = objects.every(o=>Number.isSafeInteger(o.metadata?.size)) ?
          objects.reduce((n,o)=>n+o.metadata.size,0) : null;
        const progress = stats => {
          const seconds = stats.elapsedMs/1000;
          const pending = names.size - stats.completed;
          const rate = seconds ? stats.completed/seconds : 0;
          const metrics = { expected:objects.length, found:before.files.size, downloaded:downloaded.size,
            pending, failures:downloadErrors.length, retries:stats.retries, active:stats.active,
            limit:stats.limit, bytes:stats.bytes, expectedBytes, seconds:Math.round(seconds),
            filesPerSecond:Number(rate.toFixed(2)), mibPerSecond:seconds ? Number((stats.bytes/1048576/seconds).toFixed(2)) : 0,
            pauseSeconds:Math.ceil(stats.pausedMs/1000),
            etaSeconds:!pending ? 0 : stats.completed>=10 && rate && !stats.pausedMs ? Math.ceil(pending/rate) : null };
          console.log(getT('backup.storage.transfer', { ...metrics, etaSeconds:metrics.etaSeconds ?? '-', expectedBytes:expectedBytes ?? '-' }));
          dependencies.progress?.(metrics);
          if (nonInteractive && process.env.SMOONB_PROGRESS === '1') require('node:worker_threads').parentPort?.postMessage({storageProgress:metrics});
        };
        const stats = await h.transferPool(names,async (name,retryOptions) => {
          try {
            h.safePath(name);
            const file = h.stagePath(tempDir, id, name);
            const receipt = await h.downloadObject({ url: supabaseUrl, key: supabaseServiceKey, bucket: id, name, destination:file, retryOptions });
            if (!/^[a-f0-9]{64}$/.test(receipt.sha256)) throw h.fault('invalid_response');
            downloaded.set(name, receipt);
            archiveEntries.push({ name: `${projectId}/${id}/${name}`, file, bytes:receipt.bytes,
              sha256:receipt.sha256 });
            const size = expected.get(name)?.metadata?.size;
            if (size != null && Number(size) !== receipt.bytes) {
              downloadErrors.push({ path:name, code:'size_mismatch', expectedBytes:Number(size), receivedBytes:receipt.bytes });
              return false;
            }
            return receipt;
          } catch (error) {
            downloadErrors.push({ path:name, ...h.failure(error) });
            return false;
          }
        }, { signal:dependencies.signal, progress });
        Object.assign(report,{ transferMs:stats.elapsedMs, transferredBytes:stats.bytes, peakConcurrency:stats.peak, retries:stats.retries });
        console.log(getT('backup.storage.rechecking', { bucket: id }));
        const after = await h.listObjects(client, id, { onProgress });
        process.stdout.write('\n');
        const details = h.reconcile(objects, before, after, downloaded, downloadErrors);
        Object.assign(report, {
          success: details.success && remoteBuckets.has(id) && expectedBuckets.has(id),
          expectedFiles: details.expectedFiles, foundFiles: details.foundFiles, downloadedFiles: details.downloadedFiles,
          missingFiles: details.missingFiles, unexpectedFiles: details.unexpectedFiles,
          notListedFiles: details.missingFromListing.length, changedFiles: new Set([...details.changedSinceInventory, ...details.changedDuringExport]).size,
          listingFailures: details.listingErrors.length, downloadFailures: details.downloadErrors.length, consistency: details.consistency,
        });
        verification.buckets.push({ name: id, ...details, downloaded: [...downloaded].map(([name, receipt]) => ({ path: name, stagedFile: path.basename(h.stagePath(tempDir, id, name)), ...receipt })) });
      } catch (error) { report.error = h.failure(error); verification.buckets.push({ name: id, error: report.error }); }
      result.totalFiles = archiveEntries.length;
      console.log(getT('backup.storage.summary', { bucket: id, expected: report.expectedFiles, found: report.foundFiles, downloaded: report.downloadedFiles, missing: report.missingFiles, unexpected: report.unexpectedFiles || 0, changed: report.changedFiles || 0, errors: (report.listingFailures || 0) + (report.downloadFailures || 0) + (report.error ? 1 : 0) }));
      await writeJson(path.join(backupDir, result.verification), verification);
    }
    await writeJson(path.join(backupDir, result.verification), verification);
    const zipFile = `${projectId}.storage.zip`;
    console.log(getT('backup.steps.storage.creatingZip'));
    const zipStart = Date.now();
    await h.writeArchive(path.join(backupDir, zipFile), archiveEntries, { onProgress: ({bytes}) => process.stdout.write(`\rZIP: ${(bytes / 1024 / 1024).toFixed(1)} MiB   `) });
    process.stdout.write('\n');
    result.archiveMs = Date.now()-zipStart;
    result.zipFile = zipFile;
    result.zipSizeMB = ((await fs.stat(path.join(backupDir, result.zipFile))).size / 1024 / 1024).toFixed(2);
    for (const bucket of processed) bucket.verifiedFiles = bucket.success ? bucket.downloadedFiles : 0;
    result.success = processed.every(b => b.success) && !result.bucketDifferences.missing.length && !result.bucketDifferences.unexpected.length;
    console.log(getT(result.success ? 'backup.storage.complete' : 'backup.storage.incomplete'));
    if (result.success && (nonInteractive || await (dependencies.confirm || confirm)(getT('backup.steps.storage.cleanup'), false))) {
      const resolved = path.resolve(tempDir);
      if (path.dirname(resolved) !== path.resolve(backupDir)) throw h.fault('unsafe_path');
      await fs.rm(resolved, { recursive: true, force: true });
      result.tempDirCleaned = true;
    }
    return result;
  } catch (error) {
    result.success = false;
    result.error = h.failure(error);
    console.log(getT('backup.storage.failed', { code: result.error.code, status: result.error.status || '-' }));
    return result;
  }
};
