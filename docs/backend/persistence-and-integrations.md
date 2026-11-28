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
