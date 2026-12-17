const {Worker,isMainThread,parentPort,workerData} = require('node:worker_threads');

// Keep progress, terminal control sequences and raw errors from legacy steps
// off both automation streams. Only the structured result crosses this boundary.
function render({report,format,language}) {
  if (format !== 'text') return JSON.stringify(report);
  const pt = language === 'pt-BR';
  const messages = pt
    ? ['Concluído','Execução incompleta. Confira os componentes.','Confira os parâmetros e variáveis.',
      'Licença recusada.','Confira conexão, credenciais e permissões.','Backup inválido ou sem integridade verificável.',
      'Operação bloqueada por proteção. Confira o destino.','Erro inesperado.']
    : ['Completed','Incomplete operation. Check the components.','Check arguments and environment variables.',
      'License denied.','Check connectivity, credentials and permissions.','Backup invalid or missing integrity information.',
      'Operation blocked. Verify destination.','Unexpected error.'];
  const managed = report.errors.some(e=>['MANAGED_ACTION_REQUIRED','MANAGED_DATA_REQUIRES_MIGRATION'].includes(e.code));
  if (managed) messages[report.exitCode] = pt ?
    'Migração separada necessária. Preserve o backup, reponha os segredos do Vault aplicáveis e revise tarefas e histórico do cron sem ativá-las. Repetir o backup não resolve.' :
    'Separate migration required. Keep this backup, reprovision applicable Vault secrets and review cron jobs and history without enabling jobs. Exporting again will not resolve this.';
  if (report.errors.some(e=>e.code==='FUNCTION_SECRETS_REQUIRED' || e.detail?.code==='FUNCTION_SECRETS_REQUIRED'))
    messages[report.exitCode] = pt ? 'Reponha os segredos das Edge Functions no destino. Consulte required_secrets no manifesto. Preserve este backup.' :
      'Provision missing Edge Function secrets on the target. See required_secrets in the manifest. Keep this backup.';
  return [report.operation+' — '+messages[report.exitCode],report.backupId,report.restoreId,
    ...Object.entries(report.components).map(([k,v])=>k+' — '+v.status),
    ...report.warnings,...report.errors.map(e=>[e.code,...e.fields,e.detail?.code,e.detail?.sqlState,...(e.detail?.fields || [])].filter(Boolean).join(' '))].filter(Boolean).join('\n');
}
function main(argv) {
  const worker = new Worker(module.filename,{workerData:argv,stdin:true,stdout:true,stderr:true});
  worker.stdin.end();
  worker.stdout.resume();
  worker.stderr.resume();
  let result;
  worker.on('message',value=>{
    if (!value?.storageProgress) { result = value; return; }
    const metrics = value.storageProgress;
    if (process.env.SMOONB_PROGRESS === '1' && Object.values(metrics).every(n=>n===null || Number.isFinite(n))) {
      process.stderr.write(JSON.stringify({stage:'storage',...metrics})+'\n');
    }
  });
  worker.on('error',()=>{ result = undefined; });
  worker.on('exit',code=>{
    if (!result || code) result = {report:{reportVersion:1,operation:argv[0],version:require('../../package.json').version,
      exitCode:7,status:'failed',components:{},warnings:[],errors:[{code:'WORKER_FAILED',fields:[]}],durationSeconds:0}};
    process.exitCode = result.report.exitCode;
    process.stdout.write(render(result)+'\n');
  });
}
if (!isMainThread && require.main === module) {
  require('./execute').execute(workerData).then(result=>parentPort.postMessage(result));
}
module.exports = {main,render};
