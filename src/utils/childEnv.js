// Allow Docker credentials and OS settings, never the full application environment.
function childEnv(env = process.env, extra = {}) {
  const keep = /^(path|home|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|tmp|tmpdir|temp|lang|lc_all|xdg_config_home|xdg_runtime_dir|docker_(host|config|context|cert_path|tls_verify)|ssl_cert_file|ssl_cert_dir|http_proxy|https_proxy|no_proxy)$/i;
  return {...Object.fromEntries(Object.entries(env).filter(([k])=>keep.test(k))),...extra};
}

function cliInvocation(args, env) {
  const safe = childEnv(env);
  if (env.SUPABASE_ACCESS_TOKEN) safe.SUPABASE_ACCESS_TOKEN = env.SUPABASE_ACCESS_TOKEN;
  const argv = [...args];
  const index = argv.indexOf('--db-url');
  if (index >= 0) {
    const url = new URL(argv[index+1]);
    safe.PGPASSWORD = safe.SUPABASE_DB_PASSWORD = decodeURIComponent(url.password);
    url.password = '';
    argv[index+1] = url.href;
    delete safe.SUPABASE_ACCESS_TOKEN;
  }
  return {argv,env:safe};
}
module.exports = { childEnv,cliInvocation };
