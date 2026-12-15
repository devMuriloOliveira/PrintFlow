# Backend: persistência, arquivos e integrações

## PostgreSQL

O PostgreSQL é a fonte oficial dos dados de negócio. `src/db/pool.js` gerencia a conexão e `src/db/migrate.js` contém as migrações do projeto. O servidor executa migrações na inicialização, então o ambiente precisa ser confirmado antes de iniciar.

Seeds e limpeza de demonstração aceitam somente hosts locais (`localhost`, `127.0.0.1` ou `::1`). O backup usa `pg_dump`; restauração é manual e substitui dados na base indicada, exigindo confirmação explícita.

O teste de restauração da CI fixa o runner em Ubuntu 24.04, mantém o serviço PostgreSQL 16 e instala/chama os binários 16 em `/usr/lib/postgresql/16/bin`. O cliente deve acompanhar a versão principal do servidor de destino: clientes mais novos podem gerar comandos que versões anteriores não reconhecem. O runner `ubuntu-latest` migrou para Ubuntu 26.04, cujo pacote padrão observado na CI era PostgreSQL 18.

## Arquivos de impressão

O banco guarda metadados, como nome, formato, hash, tamanho e chave de armazenamento. O conteúdo do arquivo usa o provider local em desenvolvimento ou R2 em produção. O serviço valida tamanho, extensão/formato, hash, produto, impressora, material, fila e tenant antes do envio ao Agent.

## Integrações externas

- Cloudflare R2: armazenamento de objetos em produção.
- Mercado Livre: OAuth PKCE e operações de marketplace.
- Mercado Pago: checkout, assinatura e webhooks verificados.
- Stripe: configuração privada para operações de cobrança existentes.
- Resend: verificação de e-mail, recuperação de senha e avisos de abertura de suporte.
- Fila Agent: pareamento, heartbeat, comandos, progresso e métricas de impressão.

Tokens, códigos de autorização, secrets de webhook e chaves de storage não entram em documentação ou logs.

## Jobs e saúde operacional

O Backend inicia watchdogs para fila de impressão, saúde do Agent, assinaturas, despesas recorrentes e eventos operacionais. O endpoint público `/healthz` deve ser usado por monitoramento externo; o resumo operacional autenticado é restrito.

## Limitações verificadas

Os testes locais usam simuladores, fixtures e providers locais quando possível. Ainda exigem validação separada: R2 real, OAuth real, webhooks assinados, Mercado Pago em ambiente autorizado, backup restaurável em destino real e comportamento sob carga de homologação.

## 2026-11-27 — Avisos de abertura de suporte

Após a criação e confirmação do protocolo de suporte ou privacidade no banco, o Backend tenta enviar uma confirmação para o e-mail da conta solicitante e um aviso de novo chamado para `SUPPORT_INBOX_EMAIL`. Solicitações de auditoria não usam esses avisos. O aviso contém apenas o protocolo e a orientação para abrir a fila administrativa; não inclui a mensagem do cliente. O endereço da equipe é configurado no Backend, além de `RESEND_API_KEY` e `EMAIL_FROM`. Sem essa configuração, a criação do chamado continua funcionando, mas os e-mails correspondentes não são enviados. Falhas de entrega são registradas sem invalidar o protocolo.

Verificação local: `node --test BackEnd/test/support-email.test.js BackEnd/test/audit-request-lifecycle.test.js` passou (29 testes); `npm.cmd --prefix BackEnd test` passou (231 aprovados, 1 ignorado). O transporte foi simulado nos testes. Não houve envio real, alteração de dados ou publicação em produção.

## 2026-11-28 — Acesso individual do desenvolvedor ao Agent

O Backend registra o usuário emissor dos códigos de pareamento e comandos novos em colunas opcionais; registros antigos não são preenchidos retroativamente. O acesso individual ao Agent verifica usuário e associação ativos, função permitida na empresa, cadastro administrativo ativo e e-mail autorizado. O consumo do código e a seleção e confirmação de comandos usam o contexto do tenant e repetem a verificação; o acesso pelo plano da empresa é calculado sem a isenção individual. A mudança não concede o benefício aos demais membros.

Verificações: `npm.cmd --prefix BackEnd test` passou com 237 testes aprovados e um ignorado; `npm.cmd --prefix Agent test` passou com 11 testes. Em PostgreSQL 16 local isolado, com papel sem privilégios de superusuário e políticas de tenant, foram exercitados seleção individual de comando, revogação antes da confirmação, caminho por plano da empresa e confirmação única. No consumo do código de pareamento foram exercitados emissor revogado e ativo, uso único, código legado com plano habilitado e tenant diferente. Os testes não cobrem todas as rotas HTTP, concorrência real nem o pareamento completo. Produção e implantação automática não foram verificadas.

Durante a preparação do teste, `node BackEnd/src/db/runMigrations.js` carregou `.env.local` e informou sucesso usando `localhost/printflow_dev`, em vez do banco descartável pretendido. Não havia registro do estado anterior; o efeito efetivo dessa execução no banco local não foi determinado e não foi revertido. A execução posterior no banco isolado confirmou explicitamente host, porta e nome antes de migrar. Nenhuma publicação foi realizada nesta etapa.

## 2026-12-09 — Primeira etapa dos limites FREE e PRO

O cadastro e a atualização do plano FREE em `BackEnd/src/db/migrate.js` definem cinco produtos, em lugar de dez. A verificação de cota na criação permite a última vaga e rejeita uma nova criação quando o uso está no limite ou acima dele. O vínculo de produto a uma venda de marketplace passou a ser classificado como recurso `marketplaces` pelo controle central; consultas GET mantêm o comportamento anterior.

O teste `node --test BackEnd/test/subscription-entitlements.test.js BackEnd/test/mercado-pago-billing.test.js BackEnd/test/developer-resource-limits.test.js` passou com 22 testes. Antes da correção, o teste de classificação do vínculo falhou porque a rota não tinha recurso associado. As verificações usam funções e banco simulado; não exercitaram HTTP autenticado, PostgreSQL real, concorrência ou a migração. A revisão independente desta etapa não ocorreu porque os especialistas não receberam acesso às ferramentas do repositório.

`npm.cmd --prefix BackEnd test` passou com 335 testes aprovados e cinco ignorados, incluindo integrações opt-in que exigem banco descartável. `git diff --check` não apontou erros de whitespace; houve avisos de conversão de fim de linha em arquivos locais.

A migração não foi executada nesta etapa. Na próxima inicialização com este código, ela atualiza o plano FREE persistido, inclusive para empresas existentes; produtos já cadastrados não são apagados por essa alteração. Para reverter o limite persistido seria necessária uma alteração explícita no banco ou outra migração, além da reversão do código. Nenhuma publicação ou alteração intencional de dados reais ocorreu.

Permanecem pendentes a validação em PostgreSQL isolado, o teste HTTP FREE/PRO, concorrência de cotas, convites aceitos após downgrade, importação e reconciliação de marketplace após downgrade, controles seguros de impressão, atualização do resumo de uso no frontend e os demais cenários de segurança e interface da meta.

### Aceite de convite após downgrade — 2026-12-09

`BackEnd/src/repositories/invitationsRepository.js` passou a consultar o acesso da empresa dentro da transação de aceite e rejeitar o convite quando o plano não oferece equipe ou está somente leitura. O convite não é consumido na rejeição. O limite existente de usuários continua sendo verificado antes da criação. A isenção individual de desenvolvedor não é aplicada ao convidado, que ainda não tem uma identidade autenticada.

`node --test BackEnd/test/invitation-subscription.test.js BackEnd/test/subscription-entitlements.test.js BackEnd/test/authorization.test.js` passou 20 testes. O novo teste executa o repositório com pool simulado: reproduziu a tentativa de criar usuário após downgrade antes da correção, verificou a rejeição e rollback após a correção e exercitou a última vaga e o limite de oito usuários no PRO. `npm.cmd --prefix BackEnd test` passou 337 testes e ignorou cinco integrações opt-in. `git diff --check` não apontou erros de whitespace.

Não foram exercitados HTTP, PostgreSQL real, concorrência entre aceites ou alteração simultânea de plano. A revisão independente solicitada ficou pendente porque o especialista não recebeu ferramentas de acesso ao repositório. Nenhuma migração, publicação ou operação com dados reais foi realizada. A reversão do código restauraria a possibilidade de aceitar convite pendente no FREE.

### Automação de marketplace após downgrade — 2026-12-09

`BackEnd/src/services/marketplaceQueue.js` consulta o acesso da empresa na transação antes de procurar vínculo de produto ou criar novo plano de atendimento para venda sincronizada. O processamento para essa criação é interrompido quando o plano não inclui marketplace ou está somente leitura. O cancelamento continua procurando e liberando uma reserva existente mesmo sem SKU ou quando a venda requer revisão; reembolsos e expedições mantêm suas condições anteriores.

Antes da alteração, `BackEnd/test/marketplace-subscription-queue.test.js` reproduziu o acesso ao vínculo de produto em FREE e a ausência de consulta à reserva para cancelamento sem SKU. Após a correção, `node --test BackEnd/test/marketplace-subscription-queue.test.js BackEnd/test/marketplace-queue.test.js BackEnd/test/sales-fulfillment.test.js` passou 19 testes com banco simulado. `npm.cmd --prefix BackEnd test` passou 340 testes e ignorou cinco integrações opt-in antes do último ajuste restrito de cancelamento; os testes relacionados foram repetidos após esse ajuste. A revisão independente não ocorreu porque o especialista não recebeu ferramentas de acesso.

Os webhooks e a reconciliação ainda registram vendas no histórico; esta etapa bloqueia apenas a criação automática do atendimento. Permanecem pendentes a definição e validação do tratamento de novas importações após downgrade, PostgreSQL real, eventos reais, concorrência com mudança de plano e revisão de reembolsos que exigem análise. A reversão do código restaura o comportamento anterior de criação automática. Não houve migração, publicação ou operação com dados reais.

### Concorrência de cotas — 2026-12-09

`assertTenantResourceLimit` passou a adquirir bloqueio consultivo transacional por empresa e recurso antes de consultar a cota. Nos caminhos em que a contagem e a inserção usam a mesma transação, o bloqueio permanece até o commit ou rollback. O caminho da calculadora e o pareamento do Agent executam a verificação em transação separada da gravação e não estão protegidos por esta garantia; os planos padrão atuais não definem cota numérica para esses dois recursos.

Em PostgreSQL 17 descartável, limitado a `127.0.0.1:55448` e diretório dedicado `.tmp-free-quota-pg-20261209`, o teste opt-in `FILA_QUOTA_TEST_PORT=55448 node --test BackEnd/test/subscription-quota-postgres.integration.test.js` reproduziu duas inserções com quatro produtos existentes antes da alteração. Depois, uma inserção passou, a outra foi rejeitada e a contagem terminou em cinco. O teste usa tabelas sintéticas e o verificador real, mas não exercita o repositório completo, RLS, HTTP, outros recursos ou mudança simultânea de plano. O servidor descartável foi parado e seu diretório preservado. A primeira tentativa de iniciá-lo no sandbox falhou com erro de token restrito; a inicialização e a parada posteriores foram autorizadas fora do sandbox.

`npm.cmd --prefix BackEnd test` passou 340 testes e ignorou seis integrações opt-in, incluindo a nova prova de concorrência; `node --test BackEnd/test/developer-resource-limits.test.js BackEnd/test/invitation-subscription.test.js BackEnd/test/subscription-entitlements.test.js` passou 15. A primeira execução dos testes com banco simulado falhou porque os mocks não reconheciam a nova consulta de bloqueio; eles foram ajustados e a execução repetida passou. A revisão independente permanece pendente porque o especialista não recebeu acesso às ferramentas. Não houve migração nem acesso a dados reais ou publicação. Reverter o código remove o bloqueio e restaura o risco de ultrapassar cotas sob concorrência.

### Cota mensal pela data da venda — 2026-12-09

Conforme decisão do usuário, o limite de pedidos considera o mês da data da venda. `crudRepository.js` valida uma data de calendário no formato `AAAA-MM-DD`, serializa as verificações da empresa e consulta a cota do mês de destino ao criar ou mudar o mês de uma venda. Uma edição que permanece no mesmo mês não é bloqueada por já haver 15 ou mais vendas. Datas vazias ou inválidas passam a ser rejeitadas no caminho com banco; vendas históricas sem data precisam receber uma data válida ao serem editadas. Os registros existentes não são modificados pela alteração.

A listagem e o formulário de Vendas deixam a pessoa abrir e salvar uma venda com outro mês mesmo se o mês corrente estiver cheio. O aviso do mês corrente no formulário aparece quando a data selecionada pertence a esse mês; em outros meses, a API informa o limite ao tentar salvar. O resumo de uso continua mostrando o mês corrente, não uma consulta antecipada do mês selecionado.

O teste de cota por mês falhou antes da alteração e passou depois. `node --test BackEnd/test/order-monthly-limit.test.js BackEnd/test/developer-resource-limits.test.js` passou seis testes com banco simulado; a integração opt-in em PostgreSQL 17 descartável confirmou 15 vendas em janeiro bloqueadas e 14 em fevereiro permitidas, usando o verificador real e tabelas sintéticas. `npm.cmd --prefix BackEnd test` passou 344 testes e ignorou seis integrações opt-in. `node --test FrontEnd/test/sales-period.test.cjs FrontEnd/test/subscription-access.test.cjs` passou 11 testes; `npm.cmd --prefix FrontEnd run build` concluiu com avisos de dependências externas. A instância descartável foi parada e seu diretório preservado.

Não foram exercitados os repositórios completos com PostgreSQL, HTTP autenticado, concorrência de mudança de data, navegação visual ou produção. A revisão independente não ocorreu por ausência de ferramentas na sessão do especialista. Nenhum dado real, esquema ou ambiente publicado foi alterado. Reverter Backend e Frontend restaura a regra anterior, que conta apenas o mês corrente independentemente da data informada.

### Análise de equipe após downgrade — 2026-12-09

A inspeção de `invitationsRepository.js`, `membersRepository.js`, `authRepository.js` e `subscriptionEntitlements.js` confirmou que o bloqueio de novos convites e do aceite após downgrade não altera automaticamente as associações de membros já existentes. Os caminhos inspecionados de autenticação e renovação consultam o status da associação, mas não consultam a funcionalidade de equipe do plano. Assim, a retirada de equipe no FREE não está demonstrada para membros ativos anteriores ao downgrade. O responsável pelo produto definiu que somente Owner mantém acesso no FREE; os demais membros ficam bloqueados enquanto a empresa estiver nesse plano. Essa regra ainda não foi implementada nesta etapa.

A contagem atual da cota de usuários considera registros ativos em `users`; suspender uma associação em `tenant_memberships` não altera esse status. Convites pendentes não expirados também são contados na criação de um novo convite. A correspondência dessa contagem com a política de oito usuários e sua concorrência no fluxo completo permanecem por validar. Esta etapa foi somente inspeção estática: não houve testes adicionais, alteração funcional, operação com dados reais ou implantação.

### Acesso de membros no FREE — 2026-12-09

`BackEnd/src/repositories/authRepository.js` verifica o plano efetivo e o papel atual da associação: no FREE, membros não Owner são impedidos de usar sessões existentes, iniciar sessão por senha ou Google e obter sessão por MFA ou renovação. A emissão reconsulta usuário e associação e `BackEnd/src/routes/auth.js` usa a identidade atualizada na resposta. A exceção de desenvolvedor existente depende de identidade persistida e configuração autorizada. O bloqueio não apaga nem suspende associações e o retorno ao PRO permite novo acesso; logout e recuperação de senha mantêm seus caminhos públicos. Não há alteração de esquema ou dados existentes.

Em `BackEnd/test/auth-member-subscription.test.js`, dez cenários falharam antes da correção e os 12 passaram depois, usando pool simulado e handlers locais. A regressão direcionada passou 63 testes e `npm.cmd --prefix BackEnd test` passou 357, com seis integrações opt-in ignoradas. A revisão independente não apontou defeito concreto e repetiu os 12 testes. Não foram exercitados PostgreSQL ou RLS reais, roteador HTTP completo, OAuth real, entrega e confirmação de recuperação de senha ou navegador. Uma alteração de plano concorrente pode ocorrer após a leitura do acesso; a requisição seguinte volta a verificar o plano. A interface pode manter dados já carregados e não preserva o motivo do bloqueio ao falhar a renovação. Não houve publicação, implantação ou acesso a dados de produção. A reversão dos arquivos de aplicação restaura o acesso anterior de membros no FREE.

Na inspeção do tratamento geral de erros, a recusa de login ou renovação por esse motivo segue o contrato genérico HTTP 400 com mensagem, sem expor o código interno no corpo. O teste de sessão existente simula a consulta SQL e não verifica sessão revogada ou expirada nem validação cruzada de tenant pelo banco real.

Complemento PostgreSQL descartável: `cmd.exe /d /s /c "set FILA_AUTH_MEMBER_TEST_PORT=55448&& node --test BackEnd/test/auth-member-subscription-postgres.integration.test.js"` passou em PostgreSQL 17.12. A fixture validou host/porta/banco/diretório antes de criar schema aleatório, usou tabelas sintéticas com RLS habilitada e forçada e executou os caminhos do repositório com papel sem `SUPERUSER` ou `BYPASSRLS`. Confirmou sessão PRO válida, bloqueio da sessão existente após mudança para FREE, rejeição de nova sessão sem apagar membership ou refresh token, restauração no PRO e isolamento de outro tenant. Uma execução inicial da fixture falhou por aplicar condição `tenant_id` à tabela `tenants`, que usa `id`; a política da fixture foi corrigida e a repetição final passou. O início via `pg_ctl start` foi recusado pelo ambiente por token restrito; o servidor foi iniciado em primeiro plano. Uma primeira interrupção foi recuperada automaticamente pelo PostgreSQL na inicialização seguinte; a instância foi então parada de forma limpa com `pg_ctl stop -m fast`. O schema e papel temporários foram removidos pelo teste e o diretório do cluster de teste foi preservado. Isso não substitui a validação contra o schema completo migrado nem o roteador HTTP real. Nenhum dado de produção foi acessado ou alterado.
