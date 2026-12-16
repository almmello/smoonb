# Operação sem interação · 1.1.2

Use uma máquina persistente licenciada. Leia os [termos](../../LICENSE.pt-BR.md) antes de aceitá-los. Cada backup ou restauração passa pela validação normal, que pode vincular a licença e contabilizar a execução. Não use uma chave pessoal em runners temporários. Consulte o [piloto privado do GitHub Actions](github/README.md). As instruções abaixo descrevem o modo local.

## Primeiro backup

Configure as variáveis da **origem** em ambiente confiável. Copie o [exemplo completo](pt-BR.json) para smoonb.config.json, ajustando a referência opcional $schema para ./node_modules/smoonb/src/automation/schema.json. Sem --config são usados os padrões internos. O CLI não procura arquivos do projeto automaticamente.

```sh
npm install --save-exact smoonb@1.1.2
npx smoonb check --non-interactive --config smoonb.config.json
npx smoonb backup --non-interactive --accept-terms --config smoonb.config.json
```

O check local não chama o validador nem grava no projeto remoto. Verifica Node, CLI incluído e Docker quando necessários, espaço livre em bytes, acesso ao diretório, leitura das APIs selecionadas, versão e acesso ao PostgreSQL em transação somente de leitura. O Docker pode baixar a imagem do cliente se estiver ausente. As verificações não comprovam todas as permissões de escrita, envio de e-mail, saldo de licença ou espaço suficiente para concluir a operação. Os comandos de execução repetem a verificação antes de autorizar. Use Node LTS 22, 24 ou 26. O Supabase CLI incluído está fixado em 2.122.1. As operações SQL exigem Docker.

## Restauração

Use outro ambiente com as credenciais do **destino**. Informe o backupId retornado pelo backup e configure o diretório que contém essa pasta como saída. Substitua os dois marcadores entre sinais de menor e maior. O identificador de destino deve coincidir com o valor no ambiente. Use apenas arquivos de origem confiável. O SHA-256 detecta alterações em relação ao manifesto, sem autenticar seu autor.

```sh
npx smoonb check --non-interactive --operation restore --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
npx smoonb restore --non-interactive --accept-terms --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
```

A restauração automática aceita somente backups completos gerados com inventário no modo automático. Para backups anteriores, use o modo interativo. Mantenha os arquivos imutáveis durante a operação. Origens sem esquema de aplicação restaurável podem exigir preparação manual. A restauração de banco verifica objetos da aplicação, usuários de Auth e dados de Storage. Functions e Storage exigem destinos vazios para esses componentes. Ajustes específicos de configurações podem alterar um destino existente. A trava local funciona por destino no mesmo diretório de saída. Serialize execuções entre máquinas.

### Recuperar uma execução incompleta

Confira `errors[].detail`, o código de saída e `restore-*/report.json`. Guarde o diretório inteiro. Para uma falha registrada pela 1.1.1 ou posterior, repita os argumentos originais com o identificador retornado. Exemplo em PowerShell

```powershell
npx smoonb restore --non-interactive --accept-terms --config smoonb.config.json --backup-id $backupId --confirm-target $destino --resume $restoreId
```

Cada tentativa passa pelo licenciamento normal. Use a mesma versão, chave, configuração de restauração, destino, backup e diretório de saída. O diário local autenticado registra etapas e recibos. A retomada confere novamente dados, triggers, estrutura, Functions, configurações legíveis de Auth e objetos que já foram enviados, conforme as etapas concluídas. Ajustes de banco e Realtime podem ser reaplicados. Execute uma operação por destino, com a aplicação parada. Uma gravação sem recibo, processo encerrado à força, Functions parcialmente implantadas, trava abandonada ou divergência exige investigação. Se o estado for incerto, use outro destino vazio. Não edite o diário nem remova dados para forçar a retomada. Um restore incompleto da 1.1.0 não gera esse diário. Um backup completo da 1.1.0 com inventário pode ser usado em destino vazio.

O check compara os campos graváveis de Auth com a API. Os mapas de personalização de e-mail são calculados pelo serviço e conferidos após o PATCH. Teste a entrega de e-mail separadamente. O SQL verifica definições e estado dos triggers da aplicação, inclusive em tabelas gerenciadas. A etapa Storage cria buckets e arquivos pela API, confere o SHA-256 e depois reconcilia ID, proprietário, data de criação e metadados do usuário nas linhas dos uploads. Esse último ajuste por SQL é uma exceção à [recomendação de somente leitura do Supabase](https://supabase.com/docs/guides/storage/schema/design). Depende da versão e das permissões do serviço. Falhas interrompem a execução. Valide as políticas de acesso antes de liberar a aplicação.

## Configuração e credenciais

[JSON Schema](../../src/automation/schema.json) · [Exemplo completo](pt-BR.json). O arquivo exige configVersion 1. Chaves desconhecidas e tipos inválidos falham. --report e --output-dir têm precedência sobre SMOONB_REPORT e SMOONB_OUTPUT_DIR, depois output.report e output.directory e por fim json e ./backups. Caminhos relativos usam o diretório de execução. language aceita en (padrão) ou pt-BR para resumos humanos. O JSON utiliza códigos estáveis.

Os componentes remotos de backup vêm ligados. databaseSeparated inclui schema, dados e roles. Storage exige database para conferir o inventário. Migrations e custom roles são exportações auxiliares, sem etapa independente de restauração. O banco restaura as linhas de Auth. Os registros de Storage no dump servem de inventário para a etapa de Storage. Restaurar só configurações de Auth não importa usuários. localEnvironment e supabaseTemp aceitam somente false. A automação não mapeia, copia nem grava .env ou .env.local e não envia telemetria. Nunca inclua credenciais no arquivo de configuração ou em opções do terminal.

| Variável | Quando usar |
|---|---|
| SMOONB_LICENSE_KEY | Backup e restore |
| SUPABASE_PROJECT_ID | Sempre, 20 caracteres alfanuméricos minúsculos |
| SUPABASE_DB_URL, SUPABASE_POSTGRES_MAJOR | SQL e Storage. Conexão direta hospedada ou pooler compartilhado em modo sessão, porta 5432, banco postgres, senha codificada para URL, SSL obrigatório. Major correspondente 15, 16 ou 17. |
| SUPABASE_ACCESS_TOKEN | Auth, Realtime, Functions ou backup de Storage |
| SUPABASE_SERVICE_ROLE_KEY | Somente Storage |
| NEXT_PUBLIC_SUPABASE_URL | Opcional para Storage. Derivada da referência do projeto e conferida quando fornecida |
| SUPABASE_SMTP_PASSWORD | Restore ou check de Auth com SMTP personalizado |

Não é necessária chave anônima. Use credenciais de uma operação por processo. Os arquivos exportados contêm dados sensíveis como registros SQL, nomes de objetos e código de funções. A 1.1.2 não criptografa nem envia o backup a um provedor externo.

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

## Desempenho do Storage na 1.1.3

A exportação começa com até dois downloads. A cada duas rodadas bem-sucedidas sobe uma vaga até oito por padrão. Use `SMOONB_STORAGE_CONCURRENCY` entre 1 e 32 para limitar conexões simultâneas por processo. Um reduz o trabalho a uma transferência por vez. O teto protege conexões e descritores de arquivos. A quantidade de objetos é independente desse valor.

Um erro transitório reduz a concorrência pela metade. O cliente compartilha a pausa e usa até quatro tentativas por objeto com espera exponencial, variação aleatória e Retry-After. Esperas superiores a dois minutos interrompem o lote para evitar nova chamada prematura. As requisições de listagem têm prazo de 30 segundos. Uma transferência sem progresso por 120 segundos recomeça somente aquele objeto.

Com `SMOONB_PROGRESS=1`, eventos numéricos de Storage saem em stderr a cada 15 segundos de transferência e ao término de cada bucket. O resultado JSON continua em stdout. A previsão se baseia nos objetos processados e pode variar muito para tamanhos diferentes. Consulte verifiedFiles, retries, transferMs, transferredBytes, peakConcurrency e archiveMs no resumo. A verificação compara o inventário do banco com duas listagens e confere novamente o SHA-256 ao compactar.

Reserve disco para os objetos e o ZIP. Os conteúdos são processados em fluxo. Os metadados ocupam espaço proporcional ao número de caminhos. Banco e Storage não oferecem snapshot conjunto. Se houver divergência, preserve os arquivos, confira alterações na origem e refaça o backup em período estável. Se a execução for interrompida, confirme o estado do run, da licença e do artefato antes de tentar novamente. A recuperação local de um download transitório não permite retomar um disco descartado de outro runner.

## Restauração do Storage na 1.1.4

O CLI percorre o ZIP e o ZIP64 em fluxo. Antes da escrita, verifica caminhos, duplicidades, tamanhos disponíveis e CRC. No destino, relê cada objeto autenticado e compara o SHA-256 com o conteúdo esperado após o mapeamento opcional de URLs. A restauração exige um backup confiável. Valide a procedência e a assinatura antes de abrir o arquivo.

A variável `SMOONB_STORAGE_CONCURRENCY` também controla as transferências durante a restauração. Use de 1 a 32, com padrão 8. Reserve espaço temporário privado para um objeto descompactado por transferência simultânea e para o SQL de reconciliação. O inventário cresce com a quantidade de objetos e a restauração do banco ainda carrega o dump em memória. O envio é HTTP padrão, sem retomada parcial de um objeto. Em caso de interrupção, preserve o diário e confira o destino antes de repetir.

`MANAGED_DATA_REQUIRES_MIGRATION` indica dados do Supabase que exigem migração própria. A execução para antes das gravações. Guarde a cópia e planeje a migração dos recursos indicados. Repetir o mesmo backup não resolve. Para Vault, planeje a reposição protegida dos segredos. Para cron, examine histórico e tarefas em separado antes de habilitar qualquer agendamento no destino.
