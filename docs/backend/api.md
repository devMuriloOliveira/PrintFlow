# Backend: API e rotas principais

## Organização do código

- `src/server.js`: entrada do servidor HTTP.
- `src/config`: carregamento e validação de ambiente e tenant.
- `src/http`: corpo, cookies, CORS, rate limit e respostas.
- `src/routes`: handlers das rotas.
- `src/services`: regras compartilhadas, integrações e armazenamento.
- `src/repositories`: acesso por recurso.
- `src/db`: pool, migrações, seeds e operações de backup/restauração.
- `test`: testes automatizados.

## Grupos de rotas documentados

| Grupo | Exemplos |
| --- | --- |
| Autenticação | `/api/auth/register`, `/api/auth/login`, `/api/auth/refresh`, `/api/auth/logout`, `/api/auth/me` |
| Dados do aplicativo | `/api/app-data`, `/api/dashboard-summary`, `/api/reports/summary`, `/api/products`, `/api/orders`, `/api/expenses`, `/api/filaments`, `/api/printers`, `/api/marketplaces`, `/api/clients`, `/api/goals`, `/api/settings` |
| Agent | `/api/agents`, `/api/agents/pairing-code`, `/api/agents/pair`, `/api/agents/verify`, `/api/agents/heartbeat` |
| Comandos de impressora | `/api/agents/:id/discover`, `connect-printer`, `printer-status`, `printer-start`, `printer-pause`, `printer-resume`, `printer-cancel`, `printer-disconnect` |
| Cobrança | `/api/billing/mercado-pago` e operações de checkout, pausa, retomada e cancelamento |
| Webhooks | `/webhooks/mercado-pago` |
| Saúde | `/healthz` e o resumo autenticado `/api/operational-health` |

Esta é uma visão dos grupos e das rotas principais listadas na documentação e no código. Não é um contrato OpenAPI completo. Alterações de rota devem atualizar handlers, testes, clientes e documentação no mesmo trabalho.

## Contratos gerais

- Rotas de negócio devem resolver o usuário autenticado e o tenant antes de ler ou alterar dados.
- Erros e respostas usam os helpers em `src/http`.
- Operações do Agent criam comandos no Backend; o Agent executa a parte local e devolve progresso/resultado.
- Uploads de impressão validam formato, hash, tamanho, produto, impressora, material, fila e tenant antes de serem disponibilizados.
- Rotas administrativas não podem depender apenas de ocultação de menus no frontend.

## Evidência e limites

Os contratos são exercitados pelos testes em `BackEnd/test`. Uma rota que passa em teste local ainda requer verificação do ambiente hospedado quando depende de segredo, webhook, OAuth, RLS, storage externo ou serviço de pagamento.

## 2026-11-29 — Período do resumo do Dashboard

`GET /api/dashboard-summary` aceita `year` e `months`, por exemplo `?year=2026&months=1,3,11`. A lista contém de um a doze meses distintos do mesmo ano; `month` continua aceito para um único mês, sem combinar os dois parâmetros. Sem período, o Backend usa o mês atual em UTC. A resposta inclui `period` com ano, primeiro mês e lista ordenada de meses. Parâmetros inválidos ou duplicados retornam erro 400.

Indicadores financeiros, categorias e desempenho de produtos usam os meses escolhidos; as séries mensais usam o ano inteiro. Dados operacionais e metas mantêm seus próprios períodos. Datas de pedidos e despesas usam a data registrada; timestamps de vendas integradas são agrupados por calendário UTC. As consultas permanecem vinculadas ao tenant autenticado e não alteram dados.

Verificações locais: `npm.cmd --prefix BackEnd test` concluiu com 243 testes aprovados e um de restauração ignorado. Teste adicional em PostgreSQL 16 isolado, com dados sintéticos em transação revertida e papel sem superusuário, verificou meses não consecutivos, separação de anos, tenant e virada de mês com fuso. Não foram exercitados produção ou dados reais. Para implantação coordenada, disponibilizar o Backend antes do frontend, pois este valida a presença de `period.months`.

## 2026-11-29 — Período da tela de Vendas

`GET /api/orders` com paginação e `GET /api/orders/summary` aceitam período explícito `year` com quatro dígitos e `months` com lista de meses distintos, por exemplo `?year=2026&months=1,3`. A seleção filtra as vendas antes da paginação e da agregação, nas fontes direta e integrada. Os endpoints sem período mantêm o comportamento anterior para os demais consumidores; a consulta diária com `from` e `to` permanece disponível. Dados de tenant continuam derivados da sessão. Datas das vendas integradas usam calendário UTC.

Verificações locais: `npm.cmd --prefix BackEnd test` concluiu com 247 testes aprovados e um de restauração ignorado. Teste em PostgreSQL 16 isolado, com dados sintéticos em transação revertida e papel sem superusuário, verificou resumo e listagem de janeiro e março excluindo fevereiro e outro tenant. Não foram acessados produção ou dados reais. O Backend deve ser disponibilizado antes do frontend dependente desses parâmetros.

## 2026-11-30 — Histórico de notificações

`GET /api/operational-notifications` aceita `offset` não negativo e `limit` de até 100; sem parâmetros mantém a lista das 25 mais recentes. A resposta continua sendo um array, filtrado pelo tenant e destinatário autenticados, com desempate por identificador. A central consulta 26 registros por vez para exibir 25 e indicar se há próxima página; o painel do cabeçalho continua consultando as recentes. Preferências de alerta continuam aplicadas no frontend após a paginação. Novos eventos inseridos durante a navegação podem deslocar resultados entre páginas por uso de offset.

Verificações: `node --test BackEnd/test/operational-notifications-pagination.test.js` passou 2 testes com dependências simuladas; `node --test FrontEnd/test/notification-history.test.cjs FrontEnd/test/operational-notifications.test.cjs` passou 4 testes com respostas simuladas. `npm.cmd --prefix BackEnd test` passou 249 testes e ignorou um teste de restauração por falta de banco descartável configurado; `npm.cmd --prefix FrontEnd run build` concluiu. A consulta SQL não foi exercitada em PostgreSQL nesta tarefa; navegador, acessibilidade e dispositivos móveis permanecem pendentes. Não houve migração, publicação ou alteração de dados de produção. Para publicar, disponibilizar o Backend antes do frontend; reversão exige restaurar ambos os arquivos de aplicação e testes correspondentes.
