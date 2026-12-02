# Backend: autenticação e isolamento por tenant

## Autenticação

O Backend controla cadastro, login, refresh, logout e consulta da sessão atual pelas rotas em `/api/auth`. O access token tem TTL configurável, com padrão documentado de 15 minutos; o refresh token tem padrão de 30 dias. Cookies, parsing do corpo, rate limit e respostas ficam nos módulos de `src/http`.

O projeto também possui fluxos de verificação de e-mail e MFA para perfis privilegiados, condicionados às variáveis de ambiente correspondentes. A ativação em produção exige preparar o domínio e o remetente no Resend e cadastrar os administradores no aplicativo autenticador.

## Resolução do tenant

O tenant é derivado da identidade autenticada. Repositórios e serviços devem limitar consultas e mutações ao tenant resolvido. Recursos pertencentes a outro tenant devem ser tratados como inexistentes quando esse for o contrato da rota.

As tabelas de dados do cliente devem possuir `tenant_id`; índices e chaves únicas devem incluir esse contexto quando necessário para impedir colisões entre empresas.

## Autorização

Autenticação confirma quem fez a requisição; autorização decide se essa identidade pode executar a operação. O Backend permanece responsável pela decisão, inclusive para o AdminFrontEnd e operações sensíveis de suporte, cobrança, privacidade e Agent.

## Dados sensíveis

Segredos de Agent, tokens, códigos de OAuth, chaves de integração e credenciais não devem ser armazenados ou registrados em texto puro. Dados sensíveis usam criptografia ou hash cego conforme o caso. Variáveis privadas só devem ser configuradas no ambiente apropriado.

## Verificação

Os testes relacionados incluem `auth-security.test.js`, `authorization.test.js`, `tenant-isolation.test.js`, `auth-email-tokens.test.js` e testes de configurações/autorização. Eles são evidência local; não comprovam uma revisão de RLS no banco de produção nem a configuração real dos provedores.

## Cadastro sem documento - 2026-11-26

O cadastro por e-mail e Google aceita CPF/CNPJ ausente. Quando o campo e preenchido, o Backend valida o documento; quando fica vazio, o tenant e criado sem `document_locked_at` para permitir o preenchimento posterior em **Configuracoes > Empresa**. O aviso aparece na tela de cadastro e nenhum schema ou dado existente foi alterado.

## Senha e entrega de e-mail - 2026-11-26

Os fluxos de recuperacao e troca de senha estao implementados. A recuperacao envia um link temporario por Resend em `/api/auth/password-reset/request`; a troca autenticada valida a senha atual, envia um codigo de uso unico com validade de 10 minutos e encerra as sessoes anteriores apos a confirmacao. Os testes locais `password-change-email.test.js` (1 aprovado) e `auth-email-tokens.test.js` (3 aprovados) confirmam esses comportamentos com o envio simulado.

As mensagens atuais sao texto simples montado no Backend, com assunto e instrucoes especificos para cada fluxo; nao existe template HTML ou editor de personalizacao. No ambiente local verificado, `RESEND_API_KEY` e `EMAIL_FROM` nao estao configurados, portanto nenhum envio real foi comprovado. `APP_PUBLIC_URL` esta configurada para um host local de tunel e deve ser revisada antes de testar links enviados a clientes.

## RLS e anexos de suporte - 2026-11-27

O ciclo de RLS em [`migrate.js`](../../BackEnd/src/db/migrate.js) passou a incluir as tabelas tenant-scoped `print_job_material_reservations`, `sales_fulfillment_plans` e `production_outputs`. As tabelas `tenant_audit_requests`, `tenant_audit_request_messages` e `tenant_audit_request_attachments` ficaram fora desta alteracao porque ainda existem caminhos administrativos legados que usam `query()` direto e precisam de migracao coordenada para `withPlatformAdmin()`. Nenhuma migracao foi executada contra banco local, staging ou producao nesta etapa.

O servico [`supportAttachments.js`](../../BackEnd/src/services/supportAttachments.js) agora valida a assinatura de PDF, PNG e JPEG e exige texto UTF-8 valido para `text/plain`, `text` e `text/csv`, mantendo o limite de tamanho e a allowlist de MIME existente. Os fluxos administrativos de anexos executam consultas dentro de `withPlatformAdmin()` para preservar o contexto exigido pelo RLS. A validacao de conteudo foi coberta por testes de rejeicao e aceitacao.

Verificacoes locais:

- `npm.cmd --prefix BackEnd test -- test/support-attachments.test.js` — 4 aprovados, 0 falhas.
- `npm.cmd --prefix BackEnd test` — 216 aprovados, 1 ignorado por exigir banco isolado para restore, 0 falhas.
- `git diff --check` — aprovado.

As verificacoes foram estaticas ou locais. O RLS real do PostgreSQL, o download atraves das rotas, o armazenamento externo e os ambientes de staging/producao nao foram exercitados. O risco residual e validar a segregacao entre tenants e o acesso de superadmin em um banco descartavel antes da publicacao.

Validacao adicional local em 2026-11-27: `npm.cmd --prefix BackEnd test -- test/db-pool-query-queue.test.js test/tenant-isolation.test.js test/production-inventory.test.js test/sales-fulfillment.test.js test/support-attachments.test.js` — 15 aprovados, 0 falhas. O ambiente nao possui `psql`, `pg_isready`, Docker ou `DATABASE_URL`; por isso a migracao e o RLS real continuam pendentes de uma instancia PostgreSQL local descartavel.

Essa limitacao foi resolvida temporariamente em um cluster PostgreSQL 18 descartavel na porta local 55432, usando o papel nao-superusuario `printflow_rls_test`. A migracao criou RLS forcado nas tres tabelas; Tenant A e Tenant B viram somente 1 linha propria em cada tabela, a atualizacao cruzada retornou 0 linhas, a insercao com `tenant_id` de outro tenant foi rejeitada pela politica e `withTenant()` retornou somente a linha do tenant selecionado. O cluster foi usado somente para dados ficticios e nao representa validacao de producao.

## RLS das solicitações de suporte e auditoria - 2026-11-30

O código local da migração passou a incluir `tenant_audit_requests`, `tenant_audit_request_messages` e `tenant_audit_request_attachments` nas políticas de tenant e acesso administrativo da plataforma. Os quatro backfills dessas tabelas em `BackEnd/src/db/migrate.js` executam com contexto administrativo para a reexecução após a ativação do RLS. Os acessos administrativos em `tenantAuditRequests.js` e `platformAdmin.js` e as tarefas de retenção, SLA e limpeza de anexos usam `withPlatformAdmin()` no caminho padrão. Os filtros existentes de solicitante, responsável/colaborador e visibilidade pública foram mantidos; RLS não os substitui.

Arquivos de código alterados: `BackEnd/src/db/migrate.js`, `BackEnd/src/services/tenantAuditRequests.js`, `BackEnd/src/services/platformAdmin.js`, `BackEnd/src/jobs/privacyRequestRetention.js`, `BackEnd/src/jobs/supportSlaWatchdog.js` e `BackEnd/src/jobs/supportAttachmentCleanup.js`. O teste novo é `BackEnd/test/support-rls-context.test.js`. `npm.cmd --prefix BackEnd test` passou 257 testes e ignorou três integrações opt-in; a QA independente passou 41 testes específicos e `git diff --check` não apontou erros. Os testes usam pools simulados e não executaram PostgreSQL real.

Na etapa de 2026-11-30, nenhuma migração foi aplicada e nenhum dado de produção foi acessado. Antes de publicar, é necessário executar a migração duas vezes em PostgreSQL descartável com papel sem `BYPASSRLS`, confirmar isolamento entre dois tenants nas três tabelas, rejeição de escrita cruzada e funcionamento dos caminhos administrativos e jobs. O código local e os testes não comprovam o estado nem a segurança do banco publicado.

### Tentativa de validação local — 2026-12-01

Uma tentativa de executar `migrate()` duas vezes informou uma URL para PostgreSQL descartável em loopback, mas `BackEnd/src/config/env.js` carregou `.env.local` com precedência sobre a variável informada. As duas chamadas terminaram sem erro na conexão efetiva configurada, que uma verificação posterior classificou como loopback em porta diferente da instância descartável; o destino e o impacto nos dados não foram confirmados. Uma conexão local pode ser encaminhada a outro ambiente, portanto não se pode concluir que produção não foi afetada. O banco descartável pretendido não foi migrado, e o teste não comprova isolamento nem idempotência no ambiente correto. A instância descartável criada para a tentativa foi parada; seu diretório temporário foi preservado. Não houve push ou implantação intencional. A publicação permanece bloqueada até identificar o destino, avaliar o impacto, validar a migração em instância isolada e preparar reversão e backup.

Investigação posterior autorizada, somente por metadados e em transação `READ ONLY`: a conexão efetiva aponta para `localhost:5432`, banco `printflow_dev`, papel `postgres`. O servidor informou PostgreSQL 18.6 compilado para Windows e endereço `::1`, compatível com instância local, não com a instância descartável criada para a tentativa. As três tabelas possuem RLS habilitado e forçado e suas políticas de isolamento presentes. Essa inspeção não determina o estado anterior das políticas nem identifica registros alterados pelos backfills; nenhum registro de cliente foi consultado. A validação isolada, a avaliação do impacto e a reversão seguem pendentes.

Validação isolada complementar em 2026-12-01: PostgreSQL 17.12 foi inicializado em diretório temporário próprio, restrito a `127.0.0.1:55439`, banco `rls_test` e papel proprietário sem superusuário ou `BYPASSRLS`. O processo Node definiu `NODE_TEST_CONTEXT` para impedir a leitura de `.env.local` e conferiu endereço, porta, banco, papel e privilégios antes de executar `migrate()`. A migração concluiu duas vezes no banco vazio e mais duas após incluir solicitações, mensagens e anexos sintéticos de dois tenants; os valores de status e datas de resolução/reabertura permaneceram iguais entre as duas últimas execuções. Nas três tabelas, sem contexto não houve linhas visíveis, cada tenant viu apenas sua linha, atualização de linha de outro tenant afetou zero linhas, mudar a linha própria para outro tenant foi rejeitado e o contexto administrativo viu ambas. A inserção de solicitação com tenant cruzado também foi rejeitada. O cluster foi parado e seu diretório preservado.

As verificações foram executadas por script Node via entrada padrão, usando `pool`, `withTenant`, `withPlatformAdmin` e `migrate` reais, com credenciais fictícias de processo; não constituem teste automatizado persistido. A primeira tentativa isolada parou antes de conectar por falta de segredos fictícios exigidos pela configuração; a execução seguinte definiu valores de teste. Ainda faltam inserções cruzadas de mensagens e anexos, exclusão cruzada, cenários administrativos e jobs com dados, reuso de conexões após rollback, restauração e ensaio de reversão. A comparação com o estado anterior de `printflow_dev` e a validação do backup não foram feitas. Nenhuma publicação ocorreu.

Verificações adicionais na mesma instância descartável: inserções cruzadas de mensagens e anexos foram rejeitadas; exclusões cruzadas nas três tabelas afetaram zero linhas; após rollback administrativo, a mesma conexão retornou ao pool sem privilégios ou linhas visíveis. Serviços reais de listagem do solicitante e administrador foram exercitados, incluindo solicitação de outro usuário e mensagem interna. Os jobs de SLA, retenção e limpeza executaram SQL real sobre dados sintéticos; notificações, auditoria e remoção de arquivos foram substituídas por funções simuladas. Um `pg_dump -Fc` da base sintética foi restaurado com `pg_restore --exit-on-error` em outro banco descartável; as três tabelas restauradas continham duas linhas cada. A restauração não exercitou anexos reais nem representa backup ou reversão de produção. O procedimento e seus limites constam em [publicação e reversão](../operacao/deployment-and-rollback.md).

Na validação PostgreSQL, a distribuição automática de atendimentos falhou com `42883` por comparar identificador textual com `users.id` bigint. `autoAssignPlatformSupport` passou a comparar `admin.id::text`. `BackEnd/test/support-autoassign-postgres.integration.test.js` reproduziu a falha anterior e passou após a correção em tabelas temporárias, com identificadores bigint, cargas, estados e administradores ativos e inativos. Com `FILA_SUPPORT_TEST_PORT=55439`, o teste passou; a execução normal sem porta o ignora. `npm.cmd --prefix BackEnd test` passou 259 testes e ignorou quatro integrações opt-in. Nenhuma produção foi consultada ou alterada por essa verificação.
