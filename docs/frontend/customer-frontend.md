# Frontend do cliente

## Responsabilidade

O `FrontEnd` é um aplicativo Nuxt 4/Vue 3 para a operação diária do cliente: dashboard, produtos, calculadora 3D, vendas, estoque, filamentos, impressoras, marketplaces, relatórios, notificações e configurações.

As páginas ficam em `FrontEnd/app/pages`. O estado e as chamadas principais são organizados em composables, incluindo autenticação e carregamento de dados do aplicativo.

## Áreas de navegação

- `/`: dashboard.
- `/produtos` e `/produtos/novo`: produtos e arquivos de impressão.
- `/calculadora-3d`: cálculo e fluxo de produto.
- `/vendas` e `/vendas/novo`: vendas e pedidos.
- `/estoque`: estoque e produção.
- `/filamentos`: filamentos.
- `/impressoras`: cadastro, conexão e operação local.
- `/marketplaces`: integrações e pedidos de marketplace.
- `/relatorios`: relatórios financeiros e operacionais.
- `/configuracoes`: empresa, assinatura, segurança, usuários, integrações, privacidade, backup e suporte.
- `/login`, `/verificar-email`, `/redefinir-senha` e `/aceitar-convite`: autenticação e acesso.

## Dados e autenticação

O frontend usa `NUXT_PUBLIC_API_BASE` para definir a API. As requisições autenticadas usam a sessão fornecida pelo Backend; tokens e segredos não devem ser colocados em variáveis `NUXT_PUBLIC_*`.

O modo `NUXT_PUBLIC_USE_MOCK_DATA=true` serve para revisão visual em desenvolvimento. Ele não cria sessão, não comprova persistência, não substitui todos os endpoints e não valida OAuth, cobrança ou impressoras reais.

## Agent e impressoras

Impressoras cadastradas manualmente podem ser usadas sem o Agent. Descoberta, comandos locais e integração do navegador dependem do Agent instalado e pareado, por padrão em `http://127.0.0.1:17873`.

Atualização de 2026-11-30: o console em `FrontEnd/app/components/impressoras/ImpressorasPage.vue` agrupa os comandos de impressão junto ao trabalho atual e deixa ações de conexão e revogação em uma seção própria. A fila usa rótulos específicos, campos no padrão do projeto e quebra de ações; a telemetria identifica registros potencialmente antigos e valores ausentes não aparecem como zero. O custo de energia informa as referências fixas usadas na estimativa. As minisséries do resumo foram ocultadas porque não representam uma série temporal. A mensagem de bloqueio de início é apresentada somente em itens na fila.

`npm.cmd --prefix FrontEnd run build` concluiu; `node --test BackEnd/test/agent-printer-capabilities.test.js BackEnd/test/print-job-reorder.test.js` passou quatro testes de capabilities e reordenação; `git diff --check` não apontou erros no componente. A revisão independente não identificou regressão concreta nos handlers. A automação de navegador falhou ao iniciar com `failed to write kernel assets`; layout, foco, textos longos, comandos e estados em navegador ou hardware não foram validados. Foi identificado um defeito preexistente: o botão de confirmação de pedido fica desabilitado porque a validação de início exige status `queued`, enquanto a confirmação usa `awaiting_confirmation`. A regra de confirmação não foi alterada nesta etapa. Não houve publicação, alteração de dados ou acesso à produção.

Correção posterior em 2026-11-30: `Confirmar pedido` deixa de usar a validação de início de impressão para habilitar o botão. O fluxo de aprovação continua exigindo status `awaiting_confirmation`, uma confirmação explícita do usuário e a ausência de outra ação na fila; a API faz a transição para `queued`. `Iniciar impressão` conserva a checagem de prontidão. Arquivos alterados: `FrontEnd/app/components/impressoras/ImpressorasPage.vue` e `FrontEnd/test/printer-confirmation.test.cjs`. O teste novo reproduziu o botão desabilitado antes da correção e passou depois; `node --test FrontEnd/test/*.test.cjs` passou 24 testes; `node --test BackEnd/test/print-jobs-confirmation.test.js` passou 2 testes do fluxo local; `npm.cmd --prefix FrontEnd run build` e `git diff --check` concluíram. O teste do frontend avalia as condições do template, mas não monta o componente nem executa clique ou requisição em navegador. Não houve alteração de Backend, dados, publicação ou produção.

## Limites

O build estático comprova compilação do frontend. Não comprova login, permissões, dados persistidos, integração de marketplace, cobrança, deploy na Vercel ou operação de hardware.

## Dashboard por período - 2026-11-29

O Dashboard inicia no mês e ano atuais do navegador. O botão Selecionar abre uma janela para escolher um ou mais meses do mesmo ano; a seleção só é aplicada ao salvar. Indicadores, categorias e desempenho de produtos somam os meses selecionados; os gráficos exibem os meses do ano selecionado. Operação, alertas e metas continuam associados ao estado atual ou a seus próprios períodos. O frontend confere o período retornado e ignora respostas de consultas anteriores.

`npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas. Testes locais de lógica com dados simulados cobriram meses não consecutivos, datas com fuso, respostas fora de ordem, cancelamento e seleção vazia. A validação visual, foco e interação em navegador e celular não foram concluídas: a ferramenta de navegador local estava indisponível. O Backend deve ser implantado antes do frontend; não houve publicação ou alteração de dados de produção nesta tarefa.

## Dashboard operacional - 2026-11-30

O resumo é atualizado a cada 60 segundos enquanto a página está visível e ao retornar a ela, sem sobrepor consultas automáticas. A interface informa o horário da última resposta e avisa quando preserva dados antigos após erro. O contador de filamentos usa a lista completa de itens no mínimo; o de notificações esclarece que cobre somente as 25 mais recentes. A fila continua limitada a cinco impressoras, informa trabalhos aguardando junto ao trabalho ativo, distingue status cadastrado e não apresenta progresso ausente como zero. O Backend inclui `status` e `agentStatus` na fila e retorna `progress: null` quando não informado; o mock acompanha o contrato.

Os pedidos abertos há mais de sete dias deixaram de ser chamados de atrasados, e pedidos sem registro de impressão são indicados para conferência, com orientação sobre o período em Vendas. As etapas informam que abrangem todo o histórico. O painel duplicado de estoque foi convertido em acompanhamento de metas. Os nomes dos indicadores financeiros passaram a refletir seus dados, sem alterar cálculos ou fonte financeira; foram retiradas minisséries que não correspondiam ao indicador exibido.

Verificações locais: `node --test FrontEnd/test/dashboard-operational.test.cjs BackEnd/test/dashboard-summary.test.js` passou 12 testes com dados simulados; `npm.cmd --prefix BackEnd test` passou 250 testes e ignorou um de restauração por falta de banco descartável. `node --test FrontEnd/test/*.test.cjs` passou 18 testes após atualizar a simulação do teste de navegação da página de notificações para o contrato implementado anteriormente. A primeira execução do conjunto de frontend falhou nesse teste por ausência do mock `$fetch`. `npm.cmd --prefix FrontEnd run build` concluiu. A consulta SQL alterada não foi exercitada em PostgreSQL nesta tarefa; navegador, layout, foco, telemetria real e revisão independente continuam pendentes por indisponibilidade das ferramentas/especialista. Atualização periódica é uma consulta do estado registrado, não prova de estado físico em tempo real. Os alertas de pedidos não abrem o registro específico nem alteram as regras de origem. Não houve migração, dados de produção ou publicação. Publicar o Backend antes do frontend; reverter ambos em conjunto se necessário.

Validação adicional em 2026-11-30: `$env:FILA_DASHBOARD_TEST_PORT='54396'; node --test BackEnd/test/dashboard-operational-postgres.integration.test.js` passou 1 teste contra PostgreSQL 16 temporário em loopback, usando tabelas temporárias e dados sintéticos de duas empresas. Exercitou a consulta operacional real, os totais de fila, o estado offline e progresso ausente, excluindo a segunda empresa. A consulta analítica foi simulada; autenticação, RLS e API HTTP não foram exercitadas por esse teste. A instância foi parada e seu diretório temporário removido após a execução. A automação de navegador voltou a falhar ao iniciar com `failed to write kernel assets`; layout, foco e interação continuam pendentes. Nenhum ambiente ou dado de produção foi acessado.

Correção em 2026-12-01: os quatro indicadores da dashboard sem série histórica real desativam explicitamente as minisséries padrão do `MetricCard`; o faturamento conserva sua série. O teste de renderização SSR reproduziu cinco minisséries antes da correção e uma depois; `node --test FrontEnd/test/*.test.cjs` passou 70 testes. A renderização no navegador e o layout continuam pendentes de validação visual. Não houve alteração de dados ou publicação nesta etapa.

Atualização em 2026-12-09: os quatro indicadores voltam a exibir séries mensais calculadas com as mesmas definições dos respectivos totais: custos estimados e despesas, lucro das vendas, contagem de registros de pedidos e ticket médio. O Backend acrescenta essas séries ao resumo anual; o frontend as oculta quando a API anterior não as fornece. O último rótulo dos gráficos de linha permanece visível, com espaçamento do rótulo anterior. Arquivos: `BackEnd/src/repositories/dashboardRepository.js`, `BackEnd/test/dashboard-summary.test.js`, `FrontEnd/app/composables/useAppData.ts`, `FrontEnd/app/pages/index.vue`, `FrontEnd/app/components/LineChart.vue` e `FrontEnd/test/dashboard-operational.test.cjs`.

Verificações: `node --test BackEnd/test/dashboard-summary.test.js BackEnd/test/dashboard-period-route.test.js` passou 11 testes; `npm.cmd --prefix BackEnd test` passou 321 testes e ignorou quatro dependentes de bancos isolados; `node --test FrontEnd/test/*.test.cjs` passou 98 testes antes da adição do teste específico de rótulos; `node --test FrontEnd/test/dashboard-operational.test.cjs` passou quatro testes após essa adição; `npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas. Os testes de agregação usam dados simulados e a consulta SQL analítica alterada não foi executada em PostgreSQL. Navegador, layout, sessão real e revisão independente permanecem pendentes; os especialistas não tiveram acesso às ferramentas. O componente de linha é compartilhado com outras telas. Não houve alteração de esquema, dados de produção ou publicação. Para implantação, disponibilizar o Backend antes do frontend; a versão anterior do Backend mantém os quatro minigráficos ocultos.

Validação adicional em 2026-12-09: `$env:FILA_DASHBOARD_TEST_PORT='55439'; node --test BackEnd/test/dashboard-analytics-postgres.integration.test.js` passou um teste usando PostgreSQL 17 temporário em loopback e tabelas temporárias. A consulta analítica real foi exercitada com vendas diretas e de marketplace, cancelamento, dezembro, despesas e duas empresas sintéticas; a consulta operacional foi simulada. Autenticação HTTP, RLS e dados reais não foram exercitados. A instância foi encerrada; o diretório local `.tmp-dashboard-pg-validation-20261209` permanece no workspace. A revisão independente recebeu apenas trechos fornecidos pelo coordenador, sem acesso ao diff ou execução, e não substitui revisão integral. O host de automação do navegador estava indisponível; validação visual permanece pendente. Nenhum ambiente de produção foi acessado.

## Relatórios de estoque e histórico - 2026-11-30

As seções de estoque e histórico exportam com os filtros internos efetivamente aplicados; a exportação aguarda o carregamento correspondente. A busca do histórico consulta o servidor antes da paginação, e a comparação usa o registro anterior da mesma entidade, inclusive quando está fora da página ou do período. As respostas antigas não substituem uma consulta mais recente. A interface esclarece que os filtros comerciais não classificam despesas. Foram alterados a página e os componentes de relatórios, `useAppData.ts`, o mock, as consultas e os testes de relatórios.

Verificações: `npm.cmd --prefix BackEnd test` passou 252 testes e ignorou três dependentes de configuração; `node --test FrontEnd/test/*.test.cjs` passou 20 testes; `npm.cmd --prefix FrontEnd run build` concluiu; `git diff --check` não apontou erros de espaços. O teste `BackEnd/test/reports-postgres.integration.test.js`, executado separadamente com `FILA_REPORTS_TEST_PORT` em PostgreSQL 16 temporário, passou com dados sintéticos de duas empresas. Ele exercitou as consultas, não a autenticação HTTP ou RLS. O diretório temporário foi removido após parar a instância.

O navegador local não pôde ser iniciado, e a revisão independente ficou bloqueada por falta de acesso do especialista às ferramentas; layout, foco, uso móvel e exportação por clique ainda precisam de validação manual. Não houve migração, publicação, implantação ou acesso a dados de produção. Para disponibilizar a mudança, publicar Backend antes do frontend; em reversão, restaurar as duas versões compatíveis.

Atualização em 2026-11-30: a busca digitada em estoque e histórico passou a ser separada da busca aplicada. Paginar usa a última busca enviada, evitando deslocamento incorreto quando há texto ainda não submetido. A seção Produtos do CSV/XLSX agora exporta o desempenho comercial agregado do período (pedidos, quantidade, faturamento e lucro registrado) mostrado na tela, em vez de preço, custo e margem atuais do cadastro. A exportação reutiliza a consulta do resumo do relatório e inclui os produtos do conjunto filtrado independentemente da página de vendas; o caminho legado de exportação completa mantém o catálogo.

A página de relatórios ganhou navegação local entre as quatro seções, ação de exportação agrupada com o período, filtros com hierarquia mais clara e estado de carregamento para resultados comerciais. A revisão independente identificou que esse estado desmontava Produtos durante a paginação; o bloqueio agora ocorre somente na troca de contexto, mantendo o componente montado enquanto a página de vendas carrega. Os detalhes financeiros foram distribuídos em duas colunas; o histórico ganhou quebra de texto e indicação explícita de valores anteriores e atuais. Minigráficos sem série correspondente foram ocultados nessa página. Arquivos alterados nesta atualização: `FrontEnd/app/pages/relatorios/index.vue`, `FrontEnd/app/components/relatorios/RelatorioEstoque.vue`, `RelatorioHistorico.vue`, `RelatorioFinanceiro.vue`, `FrontEnd/test/report-details.test.cjs`, `BackEnd/src/routes/reports.js` e `BackEnd/test/reports-export.test.js`.

Verificações desta atualização: dois testes de paginação falharam antes da correção e passaram depois; `node --test FrontEnd/test/*.test.cjs` passou 22 testes; `npm.cmd --prefix BackEnd test` passou 254 testes, com três ignorados por dependerem de bancos isolados; `npm.cmd --prefix FrontEnd run build` concluiu; `git diff --check` não apontou erros de espaços. O servidor local respondeu HTTP 200 para `/relatorios`, mas a automação de navegador e a sessão de controle do Windows falharam ao iniciar com `failed to write kernel assets`. HTTP e build não comprovam o layout, foco, navegação ou exportação por clique. Não houve acesso a produção, migração ou publicação. A consulta agregada adicional da exportação de Produtos não foi medida em volume real.

## Vendas por período - 2026-11-29

A tela de Vendas consulta por padrão o mês atual do navegador. O botão Selecionar abre uma janela para escolher um ou mais meses do mesmo ano; ao salvar, tabela, indicadores e gráficos usam a seleção, a página é reiniciada e o pedido em acompanhamento é desmarcado. A consulta usada para registrar vendas manuais do dia continua independente. Respostas antigas não substituem a seleção nova, e erros oferecem nova tentativa. As opções Dias, Meses e Ano definem o agrupamento do gráfico dentro do período selecionado.

Verificações: `node --test FrontEnd/test/sales-period.test.cjs` passou com oito testes; `npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas. Os testes da interface usam respostas simuladas. A ferramenta de navegador local estava indisponível, portanto não foram confirmados layout móvel, foco real e interação visual. Não houve publicação ou alteração de dados de produção; o Backend deve ser disponibilizado antes do frontend.

## Organização de marketplaces - 2026-11-27

Em `FrontEnd/app/components/marketplaces/MarketplacesPage.vue`, a navegação apresenta as seções de canais, contas conectadas e pedidos. Os canais passaram a usar blocos com resultados, ações e detalhes expansíveis de taxas; o simulador também pode ser expandido. A coluna lateral fixa foi removida e a disponibilidade de integrações fica na seção de contas. Foram mantidos os manipuladores existentes de canais, conexões, simulação e pedidos, sem alteração de API, cálculo ou dados.

`npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas e avisos do Nitro sobre dependências externas. `git diff --check` não apontou erros de espaços. O projeto não declara suíte de componentes para essa tela; não foram exercitados navegador, teclado, celular, OAuth, persistência ou fluxos de pedidos. A tabela de pedidos continua com rolagem horizontal e necessita de avaliação visual em telas pequenas. A revisão independente não pôde ser realizada porque a sessão do especialista não tinha acesso ao repositório. Nenhuma publicação, implantação ou alteração em dados de produção foi realizada.

## Aplicativo web instalável - 2026-11-27

O frontend inclui `manifest.webmanifest`, ícones PNG de 192 e 512 pixels e ícone Apple de 180 pixels, derivados da marca existente. O manifesto define o nome Filamind, início em `/` e abertura em modo `standalone`. A configuração de cabeçalho em `FrontEnd/nuxt.config.ts` referencia o manifesto e o ícone Apple.

Esta etapa não adiciona service worker, armazenamento offline, notificações push ou alterações na API. A disponibilidade da instalação e o comportamento de login no aplicativo instalado dependem do navegador e precisam ser verificados em aparelhos reais. O Agent local continua sendo um aplicativo Windows; `127.0.0.1` no celular aponta para o próprio celular.

Verificações locais: `npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas. O servidor de desenvolvimento retornou HTTP 200 para `/login`, o manifesto e os três ícones; o manifesto foi servido como `application/manifest+json` e os ícones como `image/png`. As dimensões dos ícones foram verificadas localmente. A automação do navegador estava indisponível, portanto instalação, layout móvel e fluxos autenticados não foram exercitados. Nenhuma publicação, implantação ou alteração de dados de produção foi realizada.

## Navegação móvel - 2026-11-27

Em telas de até 700 px, `MobileNav.vue` apresenta atalhos por ícone para início, vendas e produtos, além de um botão para abrir o menu existente como painel inferior. O menu conserva os destinos, subseções e bloqueios de plano da barra lateral. A troca de rota e a tecla Escape fecham o menu; o layout reserva espaço para a barra e para a área segura inferior. Acima desse limite, a barra móvel fica oculta e o menu existente permanece em uso.

Na atualização seguinte, a barra reduz sua largura ao rolar a página para baixo e retorna à largura original ao rolar para cima ou próximo ao topo. Ela também se expande ao abrir o menu, receber foco ou trocar de rota. Os atalhos mantêm altura e largura mínimas de 48 px; a transição é desativada quando o sistema solicita movimento reduzido. Foram alterados `MobileNav.vue` e `main.css`. `npm.cmd --prefix FrontEnd run build` concluiu com sucesso. A verificação visual e de interação no navegador e em aparelho físico permanece pendente; o build não comprova a resposta à rolagem. A revisão independente não foi possível porque o especialista não teve acesso ao repositório. Não houve publicação, implantação ou alteração em dados de produção.

A transição de largura da barra foi suavizada. No menu móvel, o painel desliza na abertura e no fechamento e o fundo escurecido usa transição de opacidade; a preferência de movimento reduzido continua aplicada. As alterações abrangem `AppSidebar.vue` e `main.css`. A aparência e o tempo das animações ainda precisam ser conferidos em navegador ou aparelho físico.

Foram alterados `FrontEnd/app/components/MobileNav.vue`, `AppSidebar.vue`, `app/layouts/default.vue` e `app/assets/css/main.css`. `npm.cmd --prefix FrontEnd run build` concluiu com sucesso; `git diff --check` não apontou erros de espaços. O projeto não declara script de testes de frontend. A automação visual e os especialistas de revisão não estavam disponíveis, portanto abertura, navegação, foco, acessibilidade, layout e rolagem em navegador ou celular ainda precisam de validação manual. O build não comprova esses comportamentos. Nenhuma implantação, publicação ou alteração em dados de produção foi realizada.

Na verificação posterior, o usuário relatou que a barra não aparecia no servidor local. O JavaScript do layout servido em `localhost:3000` resolvia `MobileNav` dinamicamente, enquanto os componentes existentes eram importados diretamente. Após adicionar importação explícita no layout, a resposta passou a incluir essa importação e o recurso do componente retornou HTTP 200. `npm.cmd --prefix FrontEnd run build` concluiu com sucesso. A exibição e a interação da barra no navegador do usuário permanecem pendentes de confirmação; não houve validação visual automatizada nem alteração de produção.

Na correção seguinte, a seleção da barra móvel e das subseções do menu lateral passou a consultar a rota atual do roteador, evitando depender da atualização posterior de `useRoute`. No navegador local, com largura simulada de 390 px, um clique abriu Produtos e destacou seu ícone; com 1200 px, um clique em Vendas abriu a página e destacou o item lateral. A inspeção não cobriu todos os submenus nem aparelhos físicos. `npm.cmd --prefix FrontEnd run build` concluiu com avisos de dependências externas do Nitro; `git diff --check` não apontou erros de espaços. A revisão independente não pôde ser executada por falta de acesso do especialista ao repositório. Nenhuma publicação ou mudança em dados de produção ocorreu.

Em 2026-11-27, o alinhamento de `.topbar-actions` em `FrontEnd/app/assets/css/main.css` foi ajustado para aproximar notificação e perfil da borda direita em larguras de até 780 px. Na visualização local de 390 px, os ícones ficaram à direita e o painel de notificações abriu dentro da área visível. O build `npm.cmd --prefix FrontEnd run build` concluiu e `git diff --check` não indicou erros de espaços. Não foi possível concluir a verificação visual em 320 px nem a revisão independente; não houve publicação ou alteração em dados de produção.

## Painel de notificações - 2026-11-27

O painel do cabeçalho limita sua altura à área visível e permite rolagem. Mostra as notificações não lidas entre as até 25 mais recentes carregadas e oferece acesso à página de histórico. A ação `Limpar exibidas` marca como lidas as notificações apresentadas, sem excluí-las; o estado de leitura existente pode ser compartilhado entre usuários da empresa. A página de histórico também está limitada às 25 mais recentes, sem paginação. Foram alterados `AppHeader.vue`, `useOperationalNotifications.ts` e `main.css`; os contratos da API e o esquema não foram alterados.

`node --test FrontEnd\test\operational-notifications.test.cjs` passou em dois testes com respostas simuladas, cobrindo sucesso e falha na marcação individual. `npm.cmd --prefix FrontEnd run build` concluiu com avisos do Nitro. O painel vazio foi observado localmente em larguras simuladas de 390 e 1200 px. Não foram exercitados a rolagem com muitas notificações nem o botão de limpeza no navegador, para evitar mudanças em dados reais; esses cenários e aparelhos físicos seguem pendentes. Não houve publicação, implantação ou alteração de dados de produção.

## Navegação de notificações e estoque baixo - 2026-11-27

O cabeçalho e a central encaminham tipos operacionais conhecidos para áreas internas, por meio de uma lista fixa em `FrontEnd/app/utils/notificationDestination.ts`. O texto indica a abertura de uma área geral, não de um registro específico. A navegação não aguarda a resposta da marcação de leitura; uma falha nessa marcação apresenta aviso. Tipos desconhecidos não geram destino.

Em `BackEnd/src/repositories/inventoryRepository.js`, uma movimentação de filamento que cruza de saldo acima do mínimo para saldo igual ou inferior gera `inventory.filament_low_stock`. Uma nova queda após reposição pode gerar outro aviso. O registro da notificação usa savepoint para isolar falha da inserção. Cadastro, edição direta de saldo ou limite e saldos já baixos não são cobertos por esse gatilho. Não foram alterados esquema ou contrato de API.

`node --test FrontEnd\test\notification-destination.test.cjs FrontEnd\test\operational-notifications.test.cjs` passou em seis testes. `node --test BackEnd\test\filament-low-stock-notifications.test.js` passou em três testes com cliente simulado. A suíte `npm.cmd --prefix BackEnd test` teve 219 aprovações e um teste de restauração ignorado por falta de PostgreSQL descartável. Testes simulados não comprovam transações, concorrência ou RLS em PostgreSQL real. O fluxo visual de clique e o alerta com banco real permanecem pendentes de validação. Notificações externas ao aplicativo não foram implementadas. Nenhuma publicação, implantação ou alteração de dados de produção foi realizada.

Na análise de segurança, identificou-se comportamento preexistente: o endpoint de marcação de leitura filtra por empresa e ID, mas não repete o filtro por destinatário aplicado à listagem. Uma pessoa com permissão de notificações que conheça o ID pode marcar como lida uma notificação destinada a outra pessoa da mesma empresa. A correção não integrou esta etapa e requer teste de autorização específico.

Atualização em 2026-12-01: a marcação de leitura passou a aplicar o mesmo filtro de destinatário da listagem, preservando avisos gerais, resposta 404 fora do escopo e auditoria após sucesso. `node --test BackEnd/test/operational-notifications-pagination.test.js BackEnd/test/authorization.test.js` passou 11 testes; a consulta usa simulação nos testes do handler, sem exercitar PostgreSQL ou RLS. Não houve alteração de esquema, dados reais ou implantação.

Em 2026-11-27, o aviso de filamento passou a ser acompanhado de aviso para produto sem unidades disponíveis, identificando nome e quantidade reservada. Em `inventoryRepository.js`, o evento cobre movimentações que zeram a disponibilidade; em `salesFulfillment.js`, cobre a reserva da última unidade em vendas diretas e de marketplace. A expedição de unidades já reservadas não cria outro aviso pela liberação intermediária da reserva. Saldos já indisponíveis e outros caminhos de alteração não foram retroativamente cobertos. Falhas de inserção do aviso são isoladas por savepoint, sem repetição automática.

`integrationsRepository.js` registra o aviso interno `marketplace.sale_received` como “Pedido importado para o Filamind”, inclusive para importações históricas, sem afirmar pagamento ou venda nova. A mensagem inclui plataforma, produto e data ou situação quando disponíveis e reconhecidos; não inclui ID externo nem dados de comprador. A deduplicação usa integração e hash do pedido. Falhas na consulta auxiliar ou no registro do aviso não bloqueiam a importação, mas podem ocasionar perda permanente do aviso, inclusive após falha parcial de pedido com múltiplas linhas. As rotas dos dois novos tipos apontam às áreas gerais de estoque e pedidos de marketplace.

`node --test BackEnd\test\marketplace-import-notifications.test.js BackEnd\test\product-reservation-notifications.test.js BackEnd\test\product-out-of-stock-notifications.test.js BackEnd\test\filament-low-stock-notifications.test.js` passou em 13 testes simulados. `npm.cmd --prefix BackEnd test` concluiu com 229 aprovações, nenhuma falha e um teste de restauração ignorado por falta de PostgreSQL descartável. `node --test FrontEnd\test\notification-destination.test.cjs` passou em quatro testes e `npm.cmd --prefix FrontEnd run build` concluiu. Os testes não comprovam concorrência, RLS ou savepoints em PostgreSQL real; o clique no navegador e o recebimento de pedido real não foram exercitados. Nenhuma notificação externa ao aplicativo, migração, implantação ou alteração em produção foi realizada.

## Cadastro sem documento - 2026-11-26

Na tela `/login`, CPF/CNPJ deixou de ser obrigatorio. O cliente recebe um aviso para completar o documento depois em **Configuracoes > Empresa**. A validacao continua ativa quando o valor e informado.

## Contenção responsiva de Metas e telas relacionadas - 2026-11-27

Em uma inspeção local de `/metas` com largura CSS estreita, a página apresentou rolagem horizontal e o botão `Nova meta` ficou parcialmente fora da área visível. A correção adiciona contenção de largura mínima aos conteúdos de `PageHeader` e à página de Metas, preserva a rolagem local das abas e permite quebra de valores extensos. Não foram alterados dados, cálculos, contratos de API, autenticação ou sessão.

Na inspeção das telas relacionadas, foram removidas as colunas laterais declaradas inline em Despesas e no formulário de Filamentos e substituídas por modificadores de `split-layout`, para que os breakpoints globais possam empilhá-las. Em Filamentos, a grade de três painéis e os filtros de movimentação passaram a usar classes responsivas, sem mudar os controles ou os fluxos de dados.

Arquivos alterados: `FrontEnd/app/assets/css/main.css`, `FrontEnd/app/pages/metas/index.vue`, `FrontEnd/app/pages/despesas/index.vue`, `FrontEnd/app/pages/filamentos/index.vue` e `FrontEnd/app/pages/filamentos/novo/index.vue`.

Verificações: `git diff --check` concluiu sem erros de espaços; `npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas. Os avisos de dependências externas do Nitro e de imports H3 não utilizados não impediram o build. Não há teste, lint ou typecheck de frontend declarado para esta superfície. A revisão independente não encontrou defeito verificável no diff atribuído.

A nova inspeção pós-correção por navegador foi interrompida pelo controle local da automação antes de capturar evidência final. Portanto, o build não comprova a ausência de rolagem horizontal: ainda é necessário conferir `/metas`, `/metas/nova`, `/despesas`, `/filamentos` e `/filamentos/novo` com conteúdo vazio e preenchido, texto longo e larguras de celular/tablet. Não houve publicação, implantação ou alteração de dados de produção.

Na inspeção visual posterior, a prévia local de `/metas` em 390 × 844 px mostrou título, botão, cartões de resumo, filtros e estado vazio dentro da área visível. A lista estava vazia; cartões preenchidos, textos longos, outras larguras e as demais telas não foram confirmados nessa inspeção. A tentativa de abrir a próxima tela pela automação não avançou. Não houve edição de dados ou implantação.

## Estoque, Metas e Marketplaces - 2026-11-30

Em `/estoque`, uma falha ao consultar consumos de produção pendentes agora deixa um aviso persistente com nova tentativa, sem apagar o resumo de produtos carregado. Os cartões de Estoque e Metas não exibem mais minigráficos que não representavam evolução no tempo. Em `/marketplaces`, a tabela de pedidos exibe os registros da página retornada pela API, inclusive estados finais, em vez de filtrar depois da paginação; a mensagem vazia se limita à página atual. A simulação mostra uma comparação de taxas e receita líquida estimada entre os canais cadastrados, sem custo de produção ou frete, e não calcula percentual para valor zero ou inválido. Os cartões de canais também deixam de exibir minigráficos não temporais.

Arquivos de interface alterados: `FrontEnd/app/pages/estoque/index.vue`, `FrontEnd/app/pages/metas/index.vue`, `FrontEnd/app/components/MetricCard.vue` e `FrontEnd/app/components/marketplaces/MarketplacesPage.vue`. Os testes novos estão em `FrontEnd/test/stock-pending-material.test.cjs` e `FrontEnd/test/marketplace-page.test.cjs`. `node --test FrontEnd/test/*.test.cjs` passou 31 testes após um ajuste para desabilitar a seleção de produto nos pedidos que não admitem vínculo; `npm.cmd --prefix FrontEnd run build` concluiu com 42 rotas pré-renderizadas após o ajuste. Os testes usam Vue em memória e mocks; não exercitam o DOM, a API autenticada, OAuth ou marketplaces reais. A aparência, foco e layout móvel ainda não foram confirmados em navegador. Não houve publicação nem alteração de dados de produção.

## Impressoras e Filamentos — atualização após operações — 2026-12-01

Em `ImpressorasPage.vue`, a atualização manual e as recargas após comandos do Agent solicitam dados atualizados; a sondagem silenciosa preserva o cache. O preparo de G-code verifica a fila recarregada e distingue falha de atualização da ausência do artefato. Em `filamentos/index.vue`, a movimentação força a atualização do saldo e informa falha sem repetir a operação; o histórico informa carregamento e erro e descarta respostas de seleções anteriores.

`node --test FrontEnd/test/*.test.cjs` passou 31 testes; `npm.cmd --prefix FrontEnd run build` concluiu com avisos de dependências externas. Verificações isoladas com funções e dados simulados cobriram recarga, erro e respostas fora de ordem; não comprovam API autenticada, navegador, Agent ou hardware. Essas validações permanecem pendentes. Nenhum dado real foi alterado e não houve publicação ou implantação.

## Despesas e Produtos — controles e total exibido — 2026-12-01

Em `FrontEnd/app/pages/despesas/index.vue`, o total do quadro de recorrências a vencer soma os mesmos itens exibidos, respeitando filtros, status, vencimento e limite da lista. Em `FrontEnd/app/pages/produtos/index.vue`, botões de abas sem ação foram substituídos pelo título da ficha financeira existente; histórico e detalhes adicionais não foram implementados.

A execução isolada do script de Despesas com dados sintéticos reproduziu a divergência antes da correção e passou depois para lista limitada, busca e lista vazia. `node --test FrontEnd/test/*.test.cjs` passou 31 testes; `npm.cmd --prefix FrontEnd run build` concluiu; `git diff --check` não apontou erros. A automação visual falhou ao iniciar com `failed to write kernel assets` (os error 3); permanecem pendentes a conferência visual, o teclado e o layout móvel. Não houve alteração de dados reais, publicação ou implantação.

## Cache, Clientes e exclusão de Produtos — 2026-12-01

O carregamento compartilhado invalida caches dos escopos que incluem Clientes, Produtos, Despesas ou Filamentos após alterações pertinentes. Respostas de consultas iniciadas antes de uma alteração são revalidadas, com deduplicação entre consumidores, e respostas de mutação de outro tenant não atualizam o estado ativo. A criação de Produto invalida o catálogo sem tratar a resposta de item único como lista completa. A assinatura de `loadClientOrders` aceita limite e deslocamento opcionais, preservando o padrão anterior e o filtro de vendas diretas.

O histórico de Clientes usa paginação, informa falha com nova tentativa e retorna à primeira página quando uma página posterior deixa de existir. A exclusão de Produtos informa erro e impede operações duplicadas enquanto aguarda resposta. Foram alterados `FrontEnd/app/composables/useAppData.ts`, `FrontEnd/app/pages/clientes/index.vue`, `FrontEnd/app/pages/produtos/index.vue` e os testes `app-data-cache.test.cjs`, `client-history.test.cjs` e `product-deletion.test.cjs` em `FrontEnd/test`.

`node --test FrontEnd/test/*.test.cjs` passou 48 testes com respostas simuladas, incluindo invalidação, concorrência, troca de tenant, paginação e erros. A revisão independente identificou e permitiu corrigir revalidações duplicadas e página de histórico esvaziada. A validação visual e por teclado, a API autenticada e a medição real de latência permanecem pendentes; o navegador de automação estava indisponível nas etapas anteriores. Não houve alteração de esquema, dados reais, publicação ou implantação.

## Listas e gráficos de Produtos — 2026-12-01

Clientes, Produtos, Despesas e Filamentos distinguem carregamento, falha com nova tentativa e lista vazia, sem apresentar métricas anteriores como resultado atual durante a carga. Em Filamentos, o estado vazio não apresenta calculadora ou movimentação sem seleção; a nova tentativa de saldo não repete a movimentação já registrada. O botão de nova tentativa de Metas passou a chamar a função efetivamente exportada pelo composable.

Em Produtos, os gráficos descrevem valores atuais agrupados pela data de atualização ou cadastro, sem afirmá-los como histórico de preços e custos; minigráficos sem série temporal foram ocultados. O carregamento compartilhado passou a identificar a requisição ativa para que respostas, falhas ou cancelamentos anteriores não encerrem o indicador ou substituam a carga atual. Foram alterados `useAppData.ts`, as cinco páginas afetadas e os testes `app-data-cache.test.cjs`, `list-loading.test.cjs` e `product-page.test.cjs` em `FrontEnd/test`.

`node --test FrontEnd/test/*.test.cjs` passou 69 testes, incluindo carregamentos concorrentes, tentativa forçada, estados vazios e eventos de nova tentativa com dados simulados. A revisão independente identificou uma falha de concorrência posteriormente corrigida. A automação do navegador falhou ao iniciar com `failed to write kernel assets` (os error 3); layout, foco, teclado e API autenticada permanecem sem validação nesta etapa. Nenhum dado real, esquema ou ambiente de produção foi alterado e não houve publicação.

## Validação local complementar — 2026-12-01

`node --test FrontEnd/test/*.test.cjs` passou 69 testes. `node --test BackEnd/test/reports-export.test.js BackEnd/test/operational-notifications-pagination.test.js` passou 11 testes com dados simulados, incluindo geração e inspeção de CSV/XLSX; não exercitou o clique de exportação no navegador.

Um smoke em PostgreSQL 18.6 temporário, limitado a loopback e dados sintéticos, passou 11 cenários de notificações usando os handlers e `tenantQuery`/`withTenant` reais. Foram verificadas notificações próprias e gerais, idempotência, rejeição de outro destinatário e de outro tenant, ausência de usuário, ausência de auditoria nas rejeições e isolamento RLS em SELECT, UPDATE e INSERT com papel sem superusuário ou BYPASSRLS. A tabela e política foram reproduzidas para o teste, com RLS forçado; identidade e callback de auditoria foram injetados. O teste não exercitou sessão HTTP, auditoria persistida ou esquema integral migrado. O servidor temporário foi parado; seu diretório foi preservado para inspeção. Não houve acesso a instâncias PostgreSQL existentes ou dados de produção.

O FrontEnd em `localhost:3000` respondeu HTTP 200, mas a automação retornou `The browser access host is unavailable`; não foram coletados DOM, foco, viewport ou waterfall. A origem dos dados da API local existente não foi confirmada. A medição de lentidão, o uso visual autenticado, o clique de exportação, o Agent e o hardware continuam pendentes. Nenhuma alteração funcional, publicação ou implantação foi realizada nesta validação.

## Atualização de uso do plano — 2026-12-09

O resumo de assinatura em `useSubscriptionAccess.ts` volta a consultar a API quando solicitado após uma carga concluída, permite nova tentativa após falha e associa a resposta à identidade da empresa e do usuário. Respostas de outra identidade não são apresentadas. As telas de Produtos e Impressoras solicitam atualização do resumo depois de uma exclusão confirmada. A API continua responsável pelo bloqueio efetivo; consultas já iniciadas para a mesma identidade são compartilhadas, exceto quando a atualização é forçada.

`node --test FrontEnd/test/*.test.cjs` passou 102 testes antes da inclusão do teste adicional de exclusão de impressora. A verificação focada posterior `node --test FrontEnd/test/subscription-access.test.cjs FrontEnd/test/product-deletion.test.cjs FrontEnd/test/printer-confirmation.test.cjs` passou 19 testes com dependências simuladas. Os três testes do composable falharam antes da correção e passaram depois; uma primeira execução relacionada falhou porque o mock de exclusão de produto não fornecia `load`, sendo atualizado para verificar a nova chamada. `npm.cmd --prefix FrontEnd run build` concluiu. A revisão independente solicitada não ocorreu por falta de acesso do especialista às ferramentas.

Não houve teste em navegador, sessão HTTP real ou verificação de outras abas e mudanças remotas de plano enquanto a tela permanece aberta. O resumo é atualizado quando os consumidores chamam `load`, não por monitoramento contínuo. Não houve alteração de dados reais nem publicação. A reversão consiste em restaurar os arquivos de aplicação e testes desta etapa.

## Avisos de limite em Filamentos e Metas — 2026-12-09

Os formulários de criação e duplicação exibem `PlanLimitNotice` para o recurso correspondente; a edição não exibe o aviso de criação. Após resposta de limite da API, os formulários atualizam o resumo e informam o bloqueio. Em Filamentos, a opção de salvar e adicionar outro também atualiza o uso depois da criação. O aviso compartilhado oferece o link de plano ao Owner e orienta os demais usuários a procurar o responsável pela empresa. O Backend continua decidindo a permissão e a cota.

`node --test FrontEnd/test/plan-limit-forms.test.cjs FrontEnd/test/plan-limit-notice.test.cjs` passou seis testes com respostas simuladas e renderização de template: erro de cota, edição existente, atualização após criação e mensagens por função. Antes da alteração, três testes dos formulários falharam por ausência da atualização de uso; a primeira execução do teste de template falhou por erro no próprio harness e passou após o ajuste. `node --test FrontEnd/test/*.test.cjs` passou 109 testes; `npm.cmd --prefix FrontEnd run build` concluiu; `git diff --check` não apontou erros de whitespace.

A tentativa de inventário do navegador retornou `Browsers: Error: The browser access host is unavailable`. Não houve validação visual, foco, acessibilidade em dispositivo ou sessão HTTP real. A revisão independente solicitada não ocorreu porque o especialista não recebeu ferramentas. Nenhum dado real ou ambiente publicado foi alterado; a reversão consiste em restaurar os componentes, páginas e testes desta etapa.

## Consulta e exportação de relatórios por plano — 2026-12-09

A navegação FREE para `/relatorios` deixou de redirecionar automaticamente ao upgrade; a consulta continua sujeita às permissões verificadas pela API. A barra de exportação indica a disponibilidade no PRO e apresenta o link de plano ao Owner ou orientação ao responsável para os demais usuários. A verificação efetiva permanece no Backend. O endpoint existente de exportação é único e restringe também as seções não financeiras; esta etapa não alterou essa regra.

Foram alterados `FrontEnd/app/composables/useSubscriptionAccess.ts`, `FrontEnd/app/pages/relatorios/index.vue`, `FrontEnd/app/pages/perfil/index.vue` e `FrontEnd/app/components/configuracoes/ConfiguracoesPage.vue`, além dos testes `FrontEnd/test/subscription-access.test.cjs`, `FrontEnd/test/report-plan-access.test.cjs` e `BackEnd/test/subscription-entitlements.test.js`.

`node --test FrontEnd/test/subscription-access.test.cjs FrontEnd/test/report-plan-access.test.cjs` passou cinco testes; o teste de navegação falhou antes da alteração. `node --test BackEnd/test/subscription-entitlements.test.js BackEnd/test/reports-export.test.js` passou 19 testes com funções e dados simulados. `node --test FrontEnd/test/*.test.cjs` passou 111 testes. `npm.cmd --prefix FrontEnd run build` concluiu com avisos do Nitro e de imports H3. Os testes não exercitaram HTTP autenticado nem o navegador. A revisão independente solicitada não ocorreu porque o especialista não recebeu ferramentas. Persistem a validação visual, de permissões reais e a definição de eventual acesso FREE a exportações não financeiras. Não houve alteração de dados reais, publicação ou implantação; a reversão consiste em restaurar os arquivos desta etapa.
