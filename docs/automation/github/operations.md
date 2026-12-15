# GitHub Actions · Operação do piloto / Pilot operations

[Configuração / Setup](README.md)

## Português

### Antes de depender do backup

- **Acesso**. A versão 1.1.2 publicada no npm requer que o operador habilite o serviço e conceda acesso temporário ao repositório privado. Um `check` aprovado confirma a leitura e a identidade naquele momento. O aviso `WRITE_ACCESS_NOT_TESTED` indica que ainda falta testar a restauração.
- **Agendamento**. Comece com `workflow_dispatch`. Remova o bloco `schedule` até aprovar a execução manual. Ao adicioná-lo, autorize o novo SHA para todos os fluxos necessários e registre o evento `schedule` separadamente. Aguarde uma execução com esse evento na branch padrão. O GitHub pode atrasar ou descartar disparos. Monitore a idade do último arquivo verificado com um alerta independente.
- **Guarda**. Baixe o artefato cifrado, confira assinatura, identidade da execução, manifesto e hashes. Guarde outra cópia e as chaves de recuperação separadamente. O exemplo de restore depende de um artefato disponível no GitHub. Depois do vencimento, a cópia offline exige um procedimento próprio de verificação e restauração.
- **Ensaio**. Use um destino vazio e isolado. Verifique dados, usuários, permissões efetivas, funções, políticas, arquivos e login. A aceitação da senha SMTP pela API não comprova a entrega. Teste o envio com um destinatário autorizado. Meça o tempo até a validação funcional.

### Falhas e cobrança

Um início autorizado reserva uma operação da cota de automação. Consultas, recusas e a retomada válida do mesmo restore não geram consumo adicional. Uma operação iniciada que falha continua contabilizada. A cota e o vínculo da instalação local permanecem separados.

| Sinal | Ação |
| --- | --- |
| `OIDC_DISABLED`, `NO_ACTIVE_ACCESS` | Confirme a janela de acesso e a concessão com o operador. |
| `OIDC_INVALID`, `OIDC_FORBIDDEN` | Confira permissões, repositório, SHA, evento, ambiente, projeto e operação. Nunca copie o token para os logs. |
| `DESTINATION_NOT_EMPTY` | Pare. Preserve o destino e escolha um projeto vazio. |
| `TARGET_BUSY`, `OIDC_FINALIZATION_UNCONFIRMED` | Interrompa novas tentativas. Confira o runner, as gravações e o registro do servidor antes de reconciliar a operação. |
| `LIMIT_REACHED` | Confira a cota mensal de automação com o operador antes de iniciar outro trabalho. |

Para encerrar, retire o agendamento, aguarde os jobs e confira que não há operação em aberto. Desative a concessão, retire os segredos temporários e confira a retenção dos artefatos. Se houver suspeita de exposição, revogue as credenciais no provedor.

## English

### Before relying on the backup

- **Access**. The npm release requires an enabled service and a time-bound private repository grant. A successful check verifies current identity and read access. `WRITE_ACCESS_NOT_TESTED` means a restore drill is still needed.
- **Schedule**. Start with `workflow_dispatch` only. Remove the schedule block until the manual run passes. When adding it, authorize the new commit for every required workflow and register the schedule event separately. Confirm an actual `schedule` run on the default branch. GitHub can delay or drop jobs. Monitor the age of the last verified backup independently.
- **Retention**. Download the encrypted artifact and verify signature, run identity, manifest and file hashes. Store an independent copy and recovery keys separately. The sample restore requires an available GitHub artifact. Expired artifacts require a separate offline verification and recovery procedure.
- **Drill**. Use an isolated empty destination. Compare data, users, effective privileges, functions, policies, files and login. Test SMTP delivery to an approved recipient separately. Measure time through functional verification.

### Failures and metering

An authorized start consumes one automation unit even if the operation later fails. Checks, refusals and a valid restore continuation add no charge. Local usage and device binding are separate.

| Signal | Action |
| --- | --- |
| `OIDC_DISABLED`, `NO_ACTIVE_ACCESS` | Confirm grant and service availability with the operator. |
| `OIDC_INVALID`, `OIDC_FORBIDDEN` | Review permissions, repository, SHA, event, environment, project and operation. Keep tokens out of logs. |
| `DESTINATION_NOT_EMPTY` | Stop. Preserve the target and select an empty project. |
| `TARGET_BUSY`, `OIDC_FINALIZATION_UNCONFIRMED` | Stop retries. Check active runners, writes and server records before reconciliation. |
| `LIMIT_REACHED` | Review monthly automation usage before starting another job. |

To close a pilot, remove scheduling, wait for jobs and check for unfinished operations. Disable the grant, remove temporary secrets and confirm artifact retention. Revoke suspected exposed credentials at the provider.

[GitHub schedule](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) · [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
