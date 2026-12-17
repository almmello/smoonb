# Automation roadmap / Próximas etapas

The [1.1.4 private pilot](github/README.md) includes workflow examples. General availability and managed services remain future work. Preserve the configVersion and reportVersion contracts. Workflow consumers must check exit status, summary warnings and backup-manifest.json before acting.

- 1.1.2 — verify short-lived GitHub OIDC identity server-side, restrict repository, workflow, environment and audience. Separate local bindings from automation entitlements, count retries idempotently and provide non-consuming license preflight.
- 1.2 — pinned GitHub Action, manual and scheduled backup, environment-scoped Secrets, restricted permissions, encrypted Artifacts. Encrypt before upload, keep recovery private keys outside backup jobs and report transfer failures.
- 1.3 — S3-compatible multipart uploads, transfer integrity and retention after durable verification. Preserve last known good backup.
- 1.4 — separate protected manual restore workflow, explicit target and immutable backup ID, prevent concurrent jobs, record verified steps and run recovery drills.
- 1.5 — bounded-memory SQL and ZIP restore, resumable transfers, larger runner and disk budgeting, benchmarks before capacity claims.
- 1.6 — setup assistant, sanitized summaries, failure alerts and independent monitoring for missed scheduled jobs.

Fora do piloto, use uma máquina persistente licenciada. Não copie a identidade da instalação para runners efêmeros. Mantenha origem, destino e chaves de recuperação separados. O CLI não realiza upload, criptografia, retenção nem monitoramento nesta versão.

- 1.1.4 — require the most recent failed request for OIDC resume and check the remote state before continuing.
