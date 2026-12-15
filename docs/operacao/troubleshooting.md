# Operação: diagnóstico

## API

1. Confirmar que o Backend iniciou com banco local ou autorizado.
2. Consultar `GET /healthz` sem usar dados autenticados.
3. Conferir `PORT`, `DATABASE_URL` e `CORS_ALLOWED_ORIGINS` no ambiente correto.
4. Verificar logs de migração e jobs de inicialização.
5. Para rotas protegidas, confirmar sessão, tenant e autorização antes de interpretar a resposta.

## Frontends

1. Confirmar `NUXT_PUBLIC_API_BASE` antes de iniciar o Nuxt.
2. Conferir a origem do painel na configuração CORS do Backend.
3. Separar falha de compilação, falha de rede, falha de autenticação e falha de autorização.
4. Não usar o mock visual como prova de persistência ou integração real.

## Agent

1. Consultar `http://127.0.0.1:17873/healthz` para verificar o serviço local.
2. Confirmar o diretório de dados ativo e não copiar `agent.json`, cofres ou tokens para anexos.
3. Conferir versão, API configurada, pareamento e heartbeat separadamente.
4. Usar bundle de suporte sanitizado quando necessário.
5. Não iniciar instalação, atualização ou desinstalação normal sem preservar evidências e confirmar o alvo.

## Registro do diagnóstico

Toda investigação deve registrar data, versão/commit, ambiente, comando ou procedimento, resultado observado, dados não acessados, hipótese confirmada ou descartada e próximo passo. Segredos, tokens e dados pessoais não entram no registro.

## 2026-11-27 — investigação local de lentidão de requisições

- Escopo: inspeção estática do Backend e do carregamento de dados do FrontEnd; nenhum ambiente publicado, dado real ou configuração sensível foi acessado.
- Fatos verificados: o Backend registra `Requisicao lenta` para rotas `/api/` a partir de 500 ms por padrão e `Consulta PostgreSQL lenta` a partir de 500 ms por padrão. As consultas do mesmo cliente de transação são serializadas; `npm.cmd --prefix BackEnd test -- test/db-pool-query-queue.test.js` passou (2 testes).
- Possíveis fontes que exigem medição antes de qualquer alteração: cada carregamento de `/api/app-data` pode reunir até 12 recursos; cada transação de tenant acrescenta `BEGIN`, configuração de tenant e `COMMIT`; quando `RATE_LIMIT_SHARED=true`, toda requisição também grava no PostgreSQL para rate limiting. O cliente não define timeout para `/api/app-data`, embora cancele a requisição anterior ao iniciar outra.
- Limitação: não foram coletados waterfall do navegador, logs de duração, `X-Request-Id`, plano de consulta ou métricas de Render/Neon. Portanto, nenhuma causa raiz foi confirmada e nenhuma otimização foi aplicada.
- Próximo passo: capturar uma requisição lenta específica no Network e correlacionar rota e `X-Request-Id` com os logs sanitizados `Requisicao lenta` e `Consulta PostgreSQL lenta`.

## 2026-12-09 — investigação de lentidão em várias páginas

- O usuário relatou lentidão em várias páginas. A inspeção local confirmou que a rota inicial solicita configurações por `/api/app-data` e o resumo financeiro por `/api/dashboard-summary`; o resumo é renovado a cada 60 segundos enquanto visível, e as notificações a cada 30 segundos. Outras páginas solicitam conjuntos de recursos específicos.
- `loadAppData` pode consultar até 12 recursos quando não há escopo definido. Embora use `Promise.all`, `instrumentClient` enfileira consultas do mesmo cliente PostgreSQL. A consulta do Dashboard agrega vendas, despesas e metas e também executa uma consulta operacional. Existem índices declarados para `(tenant_id, order_date)` e `(tenant_id, sold_at)`; não há plano de execução ou evidência de que sejam usados em uma requisição lenta.
- Uma única chamada local a `GET /healthz` em `127.0.0.1:3333` retornou HTTP 200 em 0,078 s. Esse endpoint não representa o carregamento autenticado, PostgreSQL ou produção e não permite concluir a causa da lentidão. O host de automação do navegador estava indisponível; não houve waterfall, tempos das rotas afetadas, logs correlacionados ou métricas do ambiente publicado.
- Nenhuma otimização foi aplicada. Próximo passo: medir a requisição lenta em uma página afetada, registrar rota, status, duração e `X-Request-Id` sem cookies ou tokens e correlacionar com logs e plano de consulta em ambiente autorizado. Nenhum dado de produção foi acessado ou alterado.

## 2026-11-30 — diagnóstico de atraso em Metas e páginas relacionadas

- Escopo: inspeção estática do carregamento `/metas`, do CRUD genérico em `useAppData.ts` e da consulta de metas no Backend. Nenhum código funcional foi alterado; produção, dados reais e credenciais não foram acessados.
- Fato verificado: Metas renderiza um `useState` separado (`goals`), enquanto `createItem`, `updateItem` e `deleteItem` atualizam `data.value` via `setResource()` sem sincronizar esse estado separado. A lista pode permanecer desatualizada após criar/editar/excluir; o retorno ao escopo de Metas também pode reaproveitar cache de até 60 segundos sem invalidação. Isso confirma uma causa de inconsistência visual, não mede latência da API.
- Fato verificado: a página não diferencia carregamento de lista vazia; antes da resposta inicial, pode exibir o estado “Crie sua primeira meta”. Outras páginas usam o estado principal por recurso e não compartilham essa divergência específica, mas o cache de escopo de 60 segundos e o endpoint `/api/app-data` são comuns.
- Hipótese pendente de medição: a consulta `readGoals` agrega pedidos e vendas rastreadas no intervalo da meta. Sem duração de requisição/consulta e plano de execução, não é possível atribuir lentidão ao PostgreSQL nem às demais páginas.
- Limitação: a automação do navegador retornou `Browsers: Error: The browser access host is unavailable`; não foi possível coletar Network, DOM, console ou duração real. Nenhuma meta foi criada/excluída e nenhum teste foi executado.
- Próximo passo: após restabelecer navegador local/DEV inspecionável, medir `/api/app-data?resources=goals` e CRUD no Network, correlacionando `X-Request-Id` com os logs lentos do Backend. Corrigir sincronização/invalidação só após autorização de implementação; validar carregamento, criação, exclusão e navegação de retorno com fixture segura.

## 2026-12-01 — correção local da atualização de Metas

- `FrontEnd/app/composables/useAppData.ts` sincroniza a lista de metas e seu cache após criar, editar ou excluir, preserva a lista mais recente contra respostas de carregamento anteriores à mutação e evita aplicar a resposta de uma mutação de metas após troca de tenant. O modo demonstrativo mantém as alterações de metas durante a navegação.
- `FrontEnd/app/pages/metas/index.vue` distingue carregamento e erro da lista vazia e oferece nova tentativa em caso de falha.
- `node --test FrontEnd/test/*.test.cjs`: 31 testes aprovados após correção de uma falha inicial na inicialização de dados demonstrativos. A suíte existente não exercita diretamente o CRUD/cache de metas.
- `npm.cmd --prefix FrontEnd run build` passou durante a implementação; compilação não comprova interação visual ou persistência. A validação no navegador permaneceu pendente por indisponibilidade do host de automação, registrada acima; não houve acesso a produção, alteração de dados reais ou implantação.
- Pendente: exercitar criação, edição, exclusão, retorno à lista e resposta concorrente em ambiente local seguro; medir a latência real de API e banco antes de concluir sobre desempenho em outras páginas.
