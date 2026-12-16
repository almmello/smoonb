const { ConfigurationPlanError, ConfigurationVerificationError } = require('./management');
const safe = new Set([...require('./auth-fields.json'), 'mailer_subjects_custom_contents',
  'mailer_templates_custom_contents','private_only','suspend','connection_pool','postgres_changes_pool',
  'presence_enabled','max_events_per_second','max_payload_size_in_kb','max_presence_events_per_second',
  'max_concurrent_users','max_bytes_per_second','max_channels_per_client','max_joins_per_second']);

class RestoreError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function diagnostic(error,stage) {
  const result = { stage, code:'COMPONENT_FAILED', fields:[] };
  if (error.code==='MANAGED_DATA_REQUIRES_MIGRATION') {
    result.code = error.code;
    result.fields = error.fields;
  } else if (error instanceof ConfigurationPlanError || error instanceof ConfigurationVerificationError) {
    result.code = error instanceof ConfigurationPlanError ? 'CONFIG_INCOMPATIBLE' : 'CONFIG_READBACK_MISMATCH';
    result.fields = error.fields.map(k=>safe.has(k)?k:'unknown_field');
  } else if (error instanceof RestoreError) result.code = error.code;
  else if (/^Management API [a-z/]+: HTTP \d{3}$/.test(error.message)) {
    result.code = 'MANAGEMENT_HTTP_ERROR';
    result.httpStatus = Number(error.message.slice(-3));
  } else if (/^Database operation failed/.test(error.message)) {
    result.sqlState = error.message.match(/SQLSTATE ([A-Z0-9]{5})\b/)?.[1];
    result.code = result.sqlState === 'SM001' ? 'TRIGGER_MISMATCH' : result.sqlState === 'SM002' ? 'STORAGE_METADATA_MISMATCH' : 'DATABASE_FAILED';
  }
  return result;
}
module.exports = { diagnostic, RestoreError };
