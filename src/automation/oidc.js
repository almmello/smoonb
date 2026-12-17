const {randomUUID,createHash} = require('node:crypto');
const {Failure} = require('./config');

const service = 'https://www.smoonb.com/v1/license/github';
const denials = new Set(['OIDC_DISABLED','OIDC_INVALID','OIDC_FORBIDDEN','OIDC_REPLAY',
  'NO_ACTIVE_ACCESS','LIMIT_REACHED','RUN_CONFLICT','TARGET_BUSY','INVALID_RESUME']);

// The audience binds each short-lived proof to one exact operation and request.
// A network retry obtains a fresh proof but keeps the same request ID.
async function authorizeGitHub(plan,context,env,fetcher=fetch) {
  let url;
  try {
    url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.actions\.githubusercontent\.com$/.test(url.hostname)) throw Error();
  } catch { throw new Failure(2,'INVALID_OIDC_PROVIDER'); }
  const operation = plan.operation;
  const request = {operation,project:context.projectId,version:require('../../package.json').version,
    backup:plan.backupId || '',restore:plan.restoreId || plan.resume || '',resume:!!plan.resume,
    requestId:randomUUID()};
  if (plan.resume) {
    if (!plan.previousRequestId) throw new Failure(6,'INVALID_RESUME_STATE');
    request.previousRequestId=plan.previousRequestId;
  }
  plan.oidcRequestId=request.requestId;
  async function exchange(phase) {
    const body = JSON.stringify({...request,phase});
    url.searchParams.set('audience',service+'/'+createHash('sha256').update(body).digest('hex'));
    for (let attempt=0;attempt<2;attempt++) {
      const options = {redirect:'error',cache:'no-store'};
      try {
        const response = await fetcher(url.href,{...options,signal:AbortSignal.timeout(15000),
          headers:{Authorization:'Bearer '+env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}});
        if (!response.ok) throw Error();
        const {value} = await response.json();
        if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value || '')) throw Error();
        const result = await fetcher(service,{...options,signal:AbortSignal.timeout(20000),method:'POST',
          headers:{Authorization:'Bearer '+value,'Content-Type':'application/json'},body});
        if (result.status>=500 || result.status===429) throw Error();
        const data = await result.json();
        if (result.ok && data.allow===true && data.requestId===request.requestId && data.phase===phase) return;
        throw new Failure(3,denials.has(data.reasonCode)?data.reasonCode:'OIDC_DENIED');
      } catch (e) {
        if (e instanceof Failure) throw e;
        if (attempt) throw new Failure(4,'OIDC_UNAVAILABLE');
        await new Promise(resolve=>setTimeout(resolve,500));
      }
    }
  }
  await exchange(plan.check?'check':'start');
  return exchange;
}
module.exports = {authorizeGitHub};
