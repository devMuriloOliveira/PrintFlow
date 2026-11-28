# Portal administrativo

## Responsabilidade

O `AdminFrontEnd` é um aplicativo Nuxt 4/Vue 3 separado do painel do cliente. Ele oferece visão operacional da plataforma, suporte, empresas, auditoria e evidências de exclusão.

## Áreas de navegação

- `/login`: entrada restrita para administradores autorizados.
- `/`: indicadores da plataforma, prioridades, fila recente e SLA.
- `/solicitacoes`: fila de suporte, triagem, protocolos e atendimento.
- `/empresas`: empresas, cobrança e planos.
- `/empresas/:id`: uso, assinatura, usuários e histórico da empresa.
- `/auditoria`: eventos administrativos e acessos autorizados por empresa.
- `/exclusoes`: evidências preservadas de exclusões.

## Autorização e auditoria

O portal usa a sessão autenticada da API e verifica o acesso administrativo por uma chamada protegida ao Backend. Menus, rotas visuais e `noindex` não substituem autorização do servidor.

Ações de status, assinatura, preço, SLA, exclusão e acesso a dados de empresa podem afetar clientes ou cobrança. Devem ser exercitadas somente com empresas fictícias ou ambiente autorizado. Exportações e ações administrativas devem preservar o contrato de auditoria do Backend.

## Configuração

Use `NUXT_PUBLIC_API_BASE` para apontar para uma API local ou autorizada. A lista `PLATFORM_SUPER_ADMIN_EMAILS` é configuração privada do Backend e não pertence ao frontend.

## Limites

O build não exercita páginas protegidas, permissões, exportações, auditoria ou efeitos administrativos. Essas áreas exigem validação autenticada em ambiente seguro.

## 2026-11-27 — Atendimento por e-mail e leitura do painel

Na fila de solicitações, o responsável autorizado pode abrir o aplicativo de e-mail com o destinatário e o assunto do protocolo preenchidos. O envio e as respostas ficam nesse aplicativo de e-mail; as observações internas do painel não são enviadas ao cliente. A fila destaca chamados sem responsável. Os estilos compartilhados aumentam a legibilidade de navegação, controles e tabelas e mostram foco de teclado nas áreas administrativas.

Verificação local: `npm.cmd --prefix AdminFrontEnd run build` concluiu e gerou as 9 rotas estáticas. Não houve validação visual autenticada nem envio de e-mail real; o build não comprova essas interações. Nenhuma alteração foi publicada.

## 2026-11-27 — Central e navegação administrativa

A busca da central identifica que atua sobre os chamados carregados e também considera o número do protocolo. Quando a consulta de métricas de suporte falha, a central mostra dados indisponíveis em vez de zero e informa separadamente falhas na atualização de métricas ou regras de SLA. Links do menu recebem nome acessível e dica de identificação quando os rótulos ficam ocultos no menu compacto.

Verificação local: `npm.cmd --prefix AdminFrontEnd run build` concluiu com sucesso e gerou as rotas estáticas. A interface autenticada e os estados reais de falha da API não foram exercitados no navegador. Sem alterações de API, dados ou publicação.

## 2026-11-27 — Acesso individual de administradores

O acesso especial de desenvolvimento usa a identidade autenticada com perfil `platform_super_admin` e e-mail presente em `PLATFORM_SUPER_ADMIN_EMAILS`; a lista separada `PLATFORM_DEVELOPER_EMAILS` não é mais consultada por essa regra. A aba Usuários nos detalhes da empresa identifica esse acesso individual; a assinatura da empresa continua sendo administrada na aba Assinatura. A alteração não concede acesso aos outros membros nem modifica dados de cobrança. O acesso individual ao Agent foi tratado posteriormente; veja o registro de persistência do Backend.

Os limites de criação de produtos, clientes, impressoras, filamentos, metas e pedidos passaram a receber a identidade autenticada para a verificação. `node --test BackEnd/test/developer-resource-limits.test.js BackEnd/test/subscription-entitlements.test.js BackEnd/test/authorization.test.js BackEnd/test/tenant-isolation.test.js` passou com 19 testes; o primeiro executa consultas simuladas, sem banco real. A primeira tentativa falhou por ausência de segredos fictícios obrigatórios no teste e passou após configurar valores apenas no processo de teste. `npm.cmd --prefix BackEnd test` passou com 232 aprovados e 1 ignorado. Os builds de `AdminFrontEnd` e `FrontEnd` passaram. Não houve teste visual autenticado, alteração no Render, publicação ou operação em dados reais. A revisão independente solicitada não foi executada: o agente de revisão não tinha acesso ao repositório.
