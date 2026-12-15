# Operação sem interação · 1.1.0

Use uma máquina persistente licenciada. Leia os [termos](../../LICENSE.pt-BR.md) antes de aceitá-los. Cada backup ou restauração passa pela validação normal, que pode vincular a licença e contabilizar a execução. Não use uma chave pessoal em runners temporários. A integração oficial com o GitHub e o licenciamento de automações ainda não estão ativos.

## Primeiro backup

Configure as variáveis da **origem** em ambiente confiável. Copie o [exemplo completo](pt-BR.json) para smoonb.config.json, ajustando a referência opcional $schema para ./node_modules/smoonb/src/automation/schema.json. Sem --config são usados os padrões internos. O CLI não procura arquivos do projeto automaticamente.

```sh
npm install --save-exact smoonb@1.1.0
npx smoonb check --non-interactive --config smoonb.config.json
npx smoonb backup --non-interactive --accept-terms --config smoonb.config.json
```

O check não chama o validador nem grava no projeto remoto. Verifica Node, CLI incluído e Docker quando necessários, espaço livre em bytes, acesso ao diretório, leitura das APIs selecionadas, versão e acesso ao PostgreSQL em transação somente de leitura. O Docker pode baixar a imagem do cliente se estiver ausente. As verificações não comprovam todas as permissões de escrita, envio de e-mail, saldo de licença ou espaço suficiente para concluir a operação. Os comandos de execução repetem a verificação antes de autorizar. Use Node LTS 22, 24 ou 26. O Supabase CLI incluído está fixado em 2.122.1. As operações SQL exigem Docker.

## Restauração

Use outro ambiente com as credenciais do **destino**. Informe o backupId retornado pelo backup e configure o diretório que contém essa pasta como saída. Substitua os dois marcadores entre sinais de menor e maior. O identificador de destino deve coincidir com o valor no ambiente. Use apenas arquivos de origem confiável. O SHA-256 detecta alterações em relação ao manifesto, sem autenticar seu autor.

```sh
npx smoonb check --non-interactive --operation restore --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
npx smoonb restore --non-interactive --accept-terms --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
```

A restauração automática aceita somente backups completos gerados com inventário no modo automático. Para backups anteriores, use o modo interativo. Mantenha os arquivos imutáveis durante a operação. Origens sem esquema de aplicação restaurável podem exigir preparação manual. A restauração de banco verifica objetos da aplicação, usuários de Auth e dados de Storage. Functions e Storage exigem destinos vazios para esses componentes. Ajustes específicos de configurações podem alterar um destino existente. A trava local funciona por destino no mesmo diretório de saída. Serialize execuções entre máquinas.

A operação não tem uma transação única entre serviços. Consulte restore-*/report.json e os componentes do relatório. Se Auth concluiu e Realtime falhou, marque false em todos os demais campos de restore.components e repita check e restore somente para Realtime. Não repita gravações de banco concluídas. Para buckets parcialmente carregados, Functions parcialmente implantadas ou resultado incerto, use um projeto novo e um backup completo verificado. Antes de remover uma trava abandonada, confirme que a operação foi interrompida.

## Configuração e credenciais

[JSON Schema](../../src/automation/schema.json) · [Exemplo completo](pt-BR.json). O arquivo exige configVersion 1. Chaves desconhecidas e tipos inválidos falham. --report e --output-dir têm precedência sobre SMOONB_REPORT e SMOONB_OUTPUT_DIR, depois output.report e output.directory e por fim json e ./backups. Caminhos relativos usam o diretório de execução. language aceita en (padrão) ou pt-BR para resumos humanos. O JSON utiliza códigos estáveis.

Os componentes remotos de backup vêm ligados. databaseSeparated inclui schema, dados e roles. Storage exige database para conferir o inventário. Migrations e custom roles são exportações auxiliares, sem etapa independente de restauração. O banco inclui linhas de Auth e metadados de Storage. Restaurar só configurações de Auth não importa usuários. localEnvironment e supabaseTemp aceitam somente false. A automação não mapeia, copia nem grava .env ou .env.local e não envia telemetria. Nunca inclua credenciais no arquivo de configuração ou em opções do terminal.

| Variável | Quando usar |
|---|---|
| SMOONB_LICENSE_KEY | Backup e restore |
| SUPABASE_PROJECT_ID | Sempre, 20 caracteres alfanuméricos minúsculos |
| SUPABASE_DB_URL, SUPABASE_POSTGRES_MAJOR | SQL e Storage. Conexão direta hospedada ou pooler compartilhado em modo sessão, porta 5432, banco postgres, senha codificada para URL, SSL obrigatório. Major correspondente 15, 16 ou 17. |
| SUPABASE_ACCESS_TOKEN | Auth, Realtime, Functions ou backup de Storage |
| SUPABASE_SERVICE_ROLE_KEY | Somente Storage |
| NEXT_PUBLIC_SUPABASE_URL | Opcional para Storage. Derivada da referência do projeto e conferida quando fornecida |
| SUPABASE_SMTP_PASSWORD | Restore ou check de Auth com SMTP personalizado |

Não é necessária chave anônima. Use credenciais de uma operação por processo. Os arquivos exportados contêm dados sensíveis como registros SQL, nomes de objetos e código de funções. A 1.1.0 não criptografa nem envia o backup a um provedor externo.

Os seis campos de restore.components vêm ligados. Desligue explicitamente os componentes ausentes ou indesejados. remapServiceUrls usa true por padrão. requireEmptyTarget e rejectIncompleteBackup não podem ser desligados. realtimeLimits usa strict. A escolha keep-destination aceita somente limites positivos de capacidade conhecidos, confirmados em nova leitura. Diferenças funcionais ou de segurança falham. A aceitação da senha SMTP pela API não comprova entrega de e-mail.

## Relatórios e limites

A saída padrão contém um único documento JSON. Use --report text para resumo humano. Redirecione o JSON para fora do diretório do backup. reportVersion 1 inclui operation, version, durationSeconds, components, warnings, errors, status e exitCode. Guarde backupId e restoreId quando presentes. Os estados possíveis são success, success_with_warnings, incomplete e failed.

| Código | Significado |
|---|---|
| 0 | Sucesso, conferir avisos |
| 1 | Operação incompleta, conferir componentes e arquivos preservados |
| 2 | Parâmetros, configuração, pré-requisitos ou credenciais obrigatórias ausentes |
| 3 | Licença recusada |
| 4 | Falha de conectividade, acesso ou serviço de licença |
| 5 | Backup ausente, corrompido, incompleto ou incompatível |
| 6 | Proteção de destino ou incompatibilidade de versão |
| 7 | Falha interna inesperada |

O backup de Storage usa transferência em fluxo e ZIP64. Os metadados crescem com o número de objetos. Reserve espaço para downloads, ZIP, SQL e temporários. Banco e Storage não formam uma captura atômica. O restore ainda carrega dump e ZIP em memória. Restaurações de vários GiB não foram homologadas. Consulte o [roadmap](roadmap.md).
