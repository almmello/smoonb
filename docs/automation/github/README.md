# GitHub Actions · 1.1.4 · private pilot / piloto privado

**Escopo dos exemplos.** Os três arquivos abaixo são um ensaio independente com chaves descartáveis. O exemplo restore.yml recebe uma identidade temporária via GitHub Secrets. Nunca use a chave permanente de recuperação nesse campo. Este exemplo não inclui o agendador central nem a liberação de uso único do piloto hospedado. Para dados persistentes, mantenha uma cópia recuperável com chave offline e valide a recuperação antes de descartar a identidade de teste. Consulte o [guia de recuperação](../RECOVERY.md).

**Example scope.** These workflows are a standalone drill using disposable keys. The restore example takes a temporary identity from GitHub Secrets. Never supply a permanent recovery key. The central scheduler and single-use recovery service are separate. Keep and verify an independently recoverable offline copy before discarding the temporary identity.

[check.yml](check.yml) · [backup.yml](backup.yml) · [restore.yml](restore.yml)

[Ensaio, falhas e encerramento / Drills, failures and shutdown](operations.md)

## Português

O cliente pode usar somente o navegador. O runner Ubuntu fornece Node, Docker e as ferramentas de transporte. A instalação local no runner usa a versão exata do smoonb e traz o Supabase CLI. A publicação no npm **não libera o serviço**. Solicite habilitação antes de agendar. O OIDC autentica o job perante o smoonb. Supabase e SMTP continuam exigindo credenciais próprias.

1. Use um repositório privado dedicado. Restrinja escrita e revisão da main e dos workflows. Crie os ambientes backup e restore limitados à branch main. Proteja restore com aprovação independente onde disponível. Confira os [termos](../../../LICENSE.pt-BR.md) antes de usar os exemplos com --accept-terms. Não dê acesso a PRs, forks, código de terceiros ou runners próprios.
2. Copie os três arquivos para .github/workflows mantendo os nomes. Ajuste o cron UTC antes de habilitá-lo. Registre com o operador do smoonb os IDs numéricos do proprietário e do repositório, nome completo, workflow, branch, SHA aprovado, evento, ambiente, operação e projeto. Cada novo commit requer revisão e atualização da autorização. O agendamento usa uma autorização própria. Nunca configure SMOONB_LICENSE_KEY no runner.
3. Em cada ambiente defina as variáveis SUPABASE_PROJECT_ID e SUPABASE_POSTGRES_MAJOR. Cadastre os secrets SUPABASE_DB_URL (sessão TLS, porta 5432), SUPABASE_SERVICE_ROLE_KEY e SUPABASE_ACCESS_TOKEN próprios daquele lado. Limite o escopo e a duração. Um token de conta pode acessar outros projetos. Para restore use SUPABASE_SMTP_PASSWORD quando necessário. Os exemplos usam a configuração padrão completa, exigem destino vazio e recusam origem igual ao destino.
4. Gere as chaves abaixo em ambiente confiável. Guarde cópia offline. Em backup cadastre AGE_RECIPIENT (linha pública age1…) e SIGN_KEY_B64 (PEM privado de assinatura em base64). Em restore cadastre AGE_IDENTITY_B64 (identidade descartável do ensaio em base64), VERIFY_KEY_B64 (PEM público em base64) e SMOONB_JOURNAL_KEY (64 dígitos hexadecimais aleatórios). Não publique os arquivos. Base64 é apenas codificação.
5. Execute check e depois backup. Confira resumo, avisos, execução concluída, ID do backup e ID do artefato. O exemplo envia só data.age e assinatura, com retenção de 14 dias. Preserve outra cópia verificada antes do vencimento. Falhas de upload deixam o job vermelho mesmo se a exportação já terminou.
6. Para restaurar, informe os três IDs e confirme literalmente a referência do destino. O workflow verifica a execução, assinatura Ed25519, cifra age e manifesto. Ele tenta uma retomada no mesmo runner apenas após falha de upload com diário. Mantenha o projeto sem outras gravações. Se o runner for perdido, o exemplo não transporta o diário. Pare e investigue o estado e a trava do servidor. Uma reexecução do GitHub não recupera o disco anterior. Não force a retomada. Verifique dados, RLS e envio SMTP separadamente.

## English

No local toolchain is required. Ubuntu runs the pinned CLI, Docker and transport tools. npm publication alone does not enable service. OIDC identifies the workflow to smoonb. Supply separate Supabase and SMTP credentials.

1. Use a dedicated private repository. Protect main, require workflow review and restrict both environments (backup and restore) to main. Require independent restore approval where available. Review the [terms](../../../LICENSE) before running --accept-terms. Exclude pull requests, forks, untrusted steps and self-hosted runners.
2. Copy the three files unchanged to .github/workflows. Review the UTC schedule before enabling. Register numeric owner and repository IDs, full name, workflow, ref, approved commit SHA, event, environment, operation and project with the service operator. Review and authorize each new commit. Schedule requires a separate rule. Never supply a machine license key.
3. Configure SUPABASE_PROJECT_ID and SUPABASE_POSTGRES_MAJOR as environment variables and SUPABASE_DB_URL (TLS session port 5432), SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ACCESS_TOKEN as separate environment secrets. Limit scope and lifetime. Account tokens may access additional projects. Set SUPABASE_SMTP_PASSWORD on restore when required. Defaults select all components and require a different empty target.
4. Generate keys on a trusted system and keep offline copies. Only backup receives AGE_RECIPIENT (public age1… line) and SIGN_KEY_B64 (base64 signing PEM). Only restore receives AGE_IDENTITY_B64 (base64 disposable drill identity), VERIFY_KEY_B64 (base64 public PEM) and SMOONB_JOURNAL_KEY (64 random lowercase hex digits). Keep all private material out of Git. Base64 is encoding only.
5. Run check and backup. Review warnings and completion. Record the successful run ID, artifact ID and backup ID. Only encrypted data and signature are uploaded. Preserve a verified independent copy before the 14-day expiry. Transfer failures fail the job.
6. Manually dispatch restore with these IDs and the exact target ref. The workflow verifies provenance, signature, age encryption and manifest. It retries a recorded Storage upload failure once via --resume in the same job. Freeze writes. A runner loss discards the journal. Stop and investigate abandoned locks or unacknowledged writes. A rerun is a new machine. Independently verify data, policies and SMTP delivery.

### Linux · offline

```sh
umask 077
age-keygen -o identity.txt
age-keygen -y identity.txt > recipient.txt
openssl genpkey -algorithm Ed25519 -out sign.pem
openssl pkey -in sign.pem -pubout -out verify.pem
openssl rand -hex 32 > journal.key
for f in identity.txt sign.pem verify.pem; do base64 -w0 "$f" > "$f.b64"; done
```

[GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) · [Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

## Retomada entre runners / Cross-runner recovery

O agendamento central e o OIDC continuam restritos ao piloto. A instalação do pacote por si só não habilita o serviço. Após RESTORE_STOPPED, transfira o backup e o diretório de restauração por um canal cifrado. Mantenha a chave permanente de recuperação fora do GitHub. Use o mesmo plano, destino, versão e SMOONB_JOURNAL_KEY em todos os jobs. Confira a última tentativa no servidor antes de usar o exemplo abaixo. Se o diário estiver ausente ou desatualizado, interrompa o processo e confira o destino.

Central scheduling and OIDC require an enabled pilot. After a recorded failure, protect the backup and latest signed journal in transit. Keep permanent recovery keys outside GitHub. Reuse the same plan, destination, CLI and journal key. A missing or stale journal requires operator review. Never retry an ambiguous write automatically.

```bash
npx --no-install smoonb restore --non-interactive --auth github-oidc --accept-terms \
  --config config.json --output-dir "$RUNNER_TEMP/work" --backup-id "$BACKUP_ID" \
  --confirm-target "$SUPABASE_PROJECT_ID" --resume "$RESTORE_ID" --report json
```

Use o comando somente após aceitar os termos. Os exemplos básicos de workflow exigem configuração separada para armazenamento e recuperação protegidos.
