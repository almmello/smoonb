const { readDump, buildRestore } = require('../dump');
const { runSql } = require('../pg');
module.exports = async ({
  backupFilePath,
  targetDatabaseUrl,
  sourceProjectId,
  targetProjectId,
  remapUrls = true,
  managedData,
  triggerDigest,
  verifyOnly,
  expectedSchema,
  postgresMajor = 17,
}) => {
  const plan = buildRestore(readDump(backupFilePath), {
    sourceProjectId,
    targetProjectId,
    remapUrls,triggerDigest,verifyOnly,managedData,
  });
  const schemaDigest = (await runSql(targetDatabaseUrl, plan.sql, { postgresMajor })).split('\n').at(-1);
  if (!/^[0-9a-f]{32}$/.test(schemaDigest) || (verifyOnly && schemaDigest !== expectedSchema))
    throw new Error('Restored schema verification failed');
  return {...plan.summary,schemaDigest};
};
