# Operação: publicação e reversão

## Mapa de hospedagem

| Componente | Hospedagem documentada | Verificação necessária |
| --- | --- | --- |
| FrontEnd | Vercel | versão publicada, login e fluxos autenticados |
| AdminFrontEnd | hospedagem separada, conforme configuração do projeto | acesso administrativo e auditoria |
| BackEnd | Render | `/healthz`, logs, migrações, jobs e API autenticada |
| PostgreSQL | Neon | backup recuperável, migrações e isolamento |
| Arquivos | Cloudflare R2 em produção | upload, download, retenção e credenciais |
| Agent | release Windows | assinatura, instalação, atualização e desinstalação |

## Antes de publicar

- confirmar branch, commit e artefatos que serão publicados;
- executar os checks do componente afetado;
- confirmar variáveis e origens CORS sem expor valores;
- verificar backup recuperável antes de migração ou alteração de dados;
- separar prova local, prova de artefato e prova do ambiente publicado;
- definir como reverter a versão e quem autoriza a operação.

## Reversão

Reversão de frontend deve apontar a hospedagem para um artefato anterior conhecido. Reversão de Backend exige avaliar migrações e compatibilidade de dados antes de trocar a versão. Restauração de banco é manual e destrutiva para a base informada; não deve ser executada sem confirmação explícita do alvo e do backup.

No Agent, atualização deve preservar a instalação anterior até health check e validações passarem; a desinstalação e o rollback não devem apagar dados por padrão.

### RLS de suporte e auditoria — 2026-12-01

As alterações locais adicionam RLS forçado às três tabelas `tenant_audit_requests`, `tenant_audit_request_messages` e `tenant_audit_request_attachments`, e a migração também executa backfills. A migração é chamada na inicialização do Backend. Após sua aplicação, não se deve reverter apenas para um Backend antigo que execute consultas administrativas sem contexto: as políticas permanecem e esses acessos podem falhar ou retornar vazio. A resposta preferencial é corrigir adiante mantendo o RLS e os acessos com contexto administrativo; qualquer artefato de retorno precisa manter essa compatibilidade e ser validado antes de ser utilizado.

Antes da implantação, confirmar backup recuperável do banco e procedimento compatível com os anexos em R2, além do responsável e do alvo. Se for necessária restauração, avaliar perda de alterações posteriores e obter autorização específica: restauração substitui dados e não recupera arquivos externos automaticamente. Não desabilitar RLS como reversão automática. Um backup de dados sintéticos foi restaurado em PostgreSQL descartável local, mas não comprova a existência ou recuperação de backup de produção. Nenhuma reversão ou restauração em produção foi executada.

## Limites

Push, build local e CI verde não comprovam publicação, configuração correta de serviços externos, cobrança, RLS, webhooks ou hardware. A validação publicada precisa ser registrada separadamente em uma tarefa ou auditoria.
