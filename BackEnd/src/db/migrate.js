import {
  hasDatabase,
  query,
  withPlatformAdmin
} from './pool.js'
import { env } from '../config/env.js'

const supportReopenWindowDays = Math.min(30, Math.max(1, Number(env.supportReopenWindowDays) || 7))

// ======================================================
// TABELAS COM ISOLAMENTO POR TENANT
// ======================================================

const tenantTables = [
  'products',
  'orders',
  'print_jobs',
  'print_job_attempts',
  'expenses',
  'filaments',
  'printers',

  'agents',
  'agent_pairing_codes',
  'agent_commands',
  'agent_printers',
  'agent_event_receipts',

  'marketplaces',
  'clients',
  'goals',
  'company_settings',
  'calculator_simulations',
  'export_history',
  'marketplace_integrations',
  'marketplace_oauth_attempts',
  'marketplace_product_links',
  'tracked_sales',
  'marketplace_webhook_events',
  'financial_history',
  'inventory_movements',
  'product_inventory',
  'order_inventory_fulfillments',
  'print_job_material_reservations',
  'sales_fulfillment_plans',
  'production_outputs',
  'operational_notifications',
  'operational_audit_events',
  'tenant_memberships',
  'tenant_invitations',
  'tenant_subscriptions',
  'tenant_billing_checkouts',
  'tenant_billing_records',
  'tenant_subscription_events',
  'tenant_audit_requests',
  'tenant_audit_request_messages',
  'tenant_audit_request_attachments'
]
const platformTenantTables = new Set([
  'tenant_subscriptions',
  'tenant_billing_checkouts',
  'tenant_billing_records',
  'tenant_subscription_events',
  'tenant_audit_requests',
  'tenant_audit_request_messages',
  'tenant_audit_request_attachments'
])

// ======================================================
// HABILITAR RLS POR TENANT
// ======================================================

const enableTenantIsolation =
  async (
    table
  ) => {
    await query(
      `
        alter table ${table}
        enable row level security
      `
    )

    await query(
      `
        alter table ${table}
        force row level security
      `
    )

    await query(
      `
        drop policy if exists
          ${table}_tenant_isolation
        on ${table}
      `
    )

    await query(
      `
        create policy
          ${table}_tenant_isolation
        on ${table}

        using (
          tenant_id = current_setting('app.tenant_id', true)
          ${platformTenantTables.has(table) ? "or current_setting('app.platform_admin', true) = 'true'" : ''}
        )

        with check (
          tenant_id = current_setting('app.tenant_id', true)
          ${platformTenantTables.has(table) ? "or current_setting('app.platform_admin', true) = 'true'" : ''}
        )
      `
    )
  }

// ======================================================
// MIGRAÇÕES
// ======================================================

export const migrate =
  async () => {
    if (!hasDatabase) {
      return
    }

    // ==================================================
    // TENANTS
    // ==================================================

    await query(
      `
        create table if not exists tenants (
          id text primary key,

          name text not null,

          is_initialized
            boolean
            not null
            default false,

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          is_initialized
          boolean
          not null
          default false
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          document text
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          email text
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          phone text
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          kwh_cost
          numeric(12,4)
          not null
          default 0.68
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          currency
          text
          not null
          default 'BRL'
      `
    )

    await query(
      `
        alter table tenants
        add column if not exists
          timezone
          text
          not null
          default 'America/Sao_Paulo'
      `
    )

    await query(`alter table tenants add column if not exists account_status text not null default 'active'`)
    await query(`alter table tenants add column if not exists billing_status text not null default 'not_configured'`)
    await query(`alter table tenants add column if not exists billing_due_at timestamptz`)
    // Empresas existentes permanecem no acesso historico. Cadastros novos entram
    // no fluxo comercial e so ganham escrita apos checkout autorizado.
    await query(`alter table tenants add column if not exists billing_enforcement_exempt boolean not null default true`)
    await query(`alter table tenants add column if not exists pricing_generation integer not null default 0`)
    await query(`alter table tenants add column if not exists document_hash text`)
    await query(`alter table tenants add column if not exists document_type text`)
    await query(`alter table tenants add column if not exists document_locked_at timestamptz`)
    await query(`alter table tenants drop constraint if exists tenants_document_type_check`)
    await query(`alter table tenants add constraint tenants_document_type_check check (document_type is null or document_type in ('cpf', 'cnpj'))`)
    await query(`create unique index if not exists tenants_document_hash_unique on tenants (document_hash) where document_hash is not null and document_hash <> ''`)

    // ==================================================
    // USERS
    // ==================================================

    await query(
      `
        create table if not exists users (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name text not null,

          email text not null,

          password_hash
            text
            not null
            default '',

          role
            text
            not null
            default 'admin',

          status
            text
            not null
            default 'active',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            email
          ),

          unique (
            email
          )
        )
      `
    )

    await query(
      `
        alter table users
        add column if not exists
          password_hash
          text
          not null
          default ''
      `
    )

    await query(
      `
        alter table users
        add column if not exists
          status
          text
          not null
          default 'active'
      `
    )

    await query(
      `
        alter table users
        add column if not exists
          email_hash text
      `
    )

    await query(
      `
        alter table users
        add column if not exists
          token_version
          integer
          not null
          default 0
      `
    )

    await query(`alter table users add column if not exists google_subject text`)
    await query(`create unique index if not exists users_google_subject_unique on users (google_subject) where google_subject is not null`)

    await query(
      `
        alter table users
        add column if not exists
          platform_role
          text
          not null
          default ''
      `
    )

    await query(
      `
        update users
           set platform_role = case
             when role = 'platform_super_admin' then 'platform_super_admin'
             else ''
           end
         where platform_role is distinct from case
             when role = 'platform_super_admin' then 'platform_super_admin'
             else ''
           end
      `
    )

    await query(
      `
        create index if not exists
          users_tenant_id_idx
        on users (
          tenant_id
        )
      `
    )

    await query(
      `
        create table if not exists marketplace_oauth_attempts (
          id text primary key,
          tenant_id text not null references tenants(id) on delete cascade,
          platform text not null,
          code_verifier text not null default '',
          expires_at timestamptz not null,
          consumed_at timestamptz,
          created_at timestamptz not null default now()
        )
      `
    )

    await query(
      `
        create index if not exists marketplace_oauth_attempts_active_idx
        on marketplace_oauth_attempts (tenant_id, platform, expires_at)
        where consumed_at is null
      `
    )

    await query(
      `
        create unique index if not exists
          users_email_hash_unique
        on users (
          email_hash
        )
        where email_hash is not null
      `
    )

    // ==================================================
    // ADMINISTRACAO DA PLATAFORMA
    // ==================================================

    // Instancias antigas usam UUID para users.id, enquanto instalacoes novas
    // desta base ainda criam bigint. A FK deve acompanhar o banco existente.
    const userIdTypeResult = await query(`
      select format_type(a.atttypid, a.atttypmod) as type
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
       where c.relname = 'users'
         and a.attname = 'id'
         and a.attnum > 0
         and not a.attisdropped
       limit 1
    `)
    const platformAdminUserIdType = userIdTypeResult.rows[0]?.type === 'uuid' ? 'uuid' : 'bigint'

  await query(`
    create table if not exists api_rate_limits (
      rate_key text primary key,
      request_count integer not null default 0,
      reset_at timestamptz not null,
      updated_at timestamptz not null default now()
    )
  `)
  await query('create index if not exists api_rate_limits_reset_at_idx on api_rate_limits (reset_at)')

  await query(`
      create table if not exists tenant_memberships (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        user_id ${platformAdminUserIdType} not null references users(id) on delete cascade,
        role text not null check (role in ('owner', 'admin', 'financeiro', 'producao', 'usuario')),
        status text not null default 'active' check (status in ('active', 'suspended')),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (tenant_id, user_id)
      )
    `)

    await query(`
      insert into tenant_memberships (tenant_id, user_id, role, status)
      select tenant_id,
             id,
             case when role in ('admin', 'platform_super_admin') then 'owner' else 'usuario' end,
             case when status = 'active' then 'active' else 'suspended' end
        from users
      on conflict (tenant_id, user_id) do nothing
    `)

    await query(`create index if not exists tenant_memberships_user_id_idx on tenant_memberships (user_id)`)

    await query(`
      create table if not exists tenant_invitations (
        id text primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        email text not null,
        email_hash text not null,
        role text not null check (role in ('admin', 'financeiro', 'producao', 'usuario')),
        token_hash text not null unique,
        invited_by ${platformAdminUserIdType} not null references users(id) on delete restrict,
        expires_at timestamptz not null,
        accepted_at timestamptz,
        revoked_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`create index if not exists tenant_invitations_tenant_id_idx on tenant_invitations (tenant_id)`)
    await query(`create index if not exists tenant_invitations_email_hash_idx on tenant_invitations (email_hash)`)

    // ==================================================
    // PLANOS E ASSINATURAS INTERNAS DA PLATAFORMA
    // ==================================================

    await query(`
      create table if not exists platform_plans (
        id text primary key,
        code text not null unique,
        name text not null,
        description text not null default '',
        monthly_reference_price numeric(12,2) not null default 0 check (monthly_reference_price >= 0),
        yearly_reference_price numeric(12,2) not null default 0 check (yearly_reference_price >= 0),
        limits jsonb not null default '{}'::jsonb,
        features jsonb not null default '{}'::jsonb,
        active boolean not null default true,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`alter table platform_plans add column if not exists mercado_pago_monthly_plan_id text not null default ''`)
    await query(`alter table platform_plans add column if not exists mercado_pago_yearly_plan_id text not null default ''`)
    await query(`alter table platform_plans add column if not exists trial_days integer not null default 7`)
    await query(`alter table platform_plans add column if not exists yearly_enabled boolean not null default false`)
    await query(`alter table platform_plans drop constraint if exists platform_plans_trial_days_check`)
    await query(`alter table platform_plans add constraint platform_plans_trial_days_check check (trial_days between 0 and 30)`)
    await query(`
      create table if not exists tenant_subscriptions (
        id text primary key,
        tenant_id text not null unique references tenants(id) on delete cascade,
        plan_id text references platform_plans(id) on delete restrict,
        status text not null default 'trial' check (status in ('trial','active','past_due','grace','paused','courtesy','cancelled','ended')),
        billing_cycle text not null default 'monthly' check (billing_cycle in ('monthly','yearly','manual')),
        started_at timestamptz,
        current_period_start timestamptz,
        current_period_end timestamptz,
        trial_ends_at timestamptz,
        grace_ends_at timestamptz,
        cancelled_at timestamptz,
        cancellation_reason text not null default '',
        manual_override boolean not null default false,
        source text not null default 'manual' check (source in ('manual', 'provider')),
        provider text,
        provider_customer_id text,
        provider_subscription_id text,
        last_provider_sync_at timestamptz,
        notes text not null default '',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`alter table tenant_subscriptions add column if not exists source text not null default 'manual' check (source in ('manual', 'provider'))`)
    await query(`alter table tenant_subscriptions add column if not exists provider text`)
    await query(`alter table tenant_subscriptions add column if not exists provider_customer_id text`)
    await query(`alter table tenant_subscriptions add column if not exists provider_subscription_id text`)
    await query(`alter table tenant_subscriptions add column if not exists last_provider_sync_at timestamptz`)
    await query(`alter table tenant_subscriptions add column if not exists trial_started_at timestamptz`)
    await query(`alter table tenant_subscriptions add column if not exists trial_used_at timestamptz`)
    await query(`alter table tenant_subscriptions add column if not exists cancel_at_period_end boolean not null default false`)
    await query(`
      update tenant_subscriptions
         set trial_used_at = coalesce(trial_used_at, trial_ends_at, started_at, created_at)
       where trial_used_at is null
         and status in ('trial', 'active', 'past_due', 'grace', 'paused', 'courtesy', 'cancelled', 'ended')
    `)
    await query(`create index if not exists tenant_subscriptions_status_idx on tenant_subscriptions (status, current_period_end)`)
    await query(`create unique index if not exists tenant_subscriptions_provider_subscription_unique on tenant_subscriptions (provider, provider_subscription_id) where provider_subscription_id is not null and provider_subscription_id <> ''`)
    await query(`
      create table if not exists tenant_billing_checkouts (
        id text primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        plan_id text not null references platform_plans(id) on delete restrict,
        billing_cycle text not null check (billing_cycle in ('monthly', 'yearly')),
        amount numeric(12,2) not null check (amount > 0),
        currency text not null default 'BRL',
        status text not null default 'creating' check (status in ('creating', 'open', 'paid', 'cancelled', 'expired', 'failed')),
        provider text not null,
        provider_checkout_id text,
        checkout_url text not null default '',
        created_by text not null default '',
        expires_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`create unique index if not exists tenant_billing_checkouts_provider_unique on tenant_billing_checkouts (provider, provider_checkout_id) where provider_checkout_id is not null and provider_checkout_id <> ''`)
    await query(`create index if not exists tenant_billing_checkouts_lookup_idx on tenant_billing_checkouts (tenant_id, created_at desc)`)
    await query(`alter table tenant_billing_checkouts add column if not exists provider_plan_id text not null default ''`)
    await query(`alter table tenant_billing_checkouts add column if not exists trial_days integer not null default 0`)
    await query(`
      create table if not exists payment_provider_events (
        id bigserial primary key,
        provider text not null,
        provider_event_id text not null,
        event_type text not null,
        provider_resource_id text not null default '',
        tenant_id text references tenants(id) on delete set null,
        received_at timestamptz not null default now(),
        processed_at timestamptz,
        unique (provider, provider_event_id)
      )
    `)
    await query(`create index if not exists payment_provider_events_tenant_idx on payment_provider_events (tenant_id, received_at desc)`)
    await query(`
      create table if not exists tenant_billing_records (
        id text primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        subscription_id text references tenant_subscriptions(id) on delete set null,
        reference text not null default '',
        amount numeric(12,2) not null default 0 check (amount >= 0),
        currency text not null default 'BRL',
        due_at timestamptz,
        paid_at timestamptz,
        status text not null default 'pending' check (status in ('pending','paid','overdue','void','courtesy')),
        source text not null default 'manual' check (source in ('manual', 'provider')),
        provider text,
        provider_invoice_id text,
        notes text not null default '',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`alter table tenant_billing_records add column if not exists source text not null default 'manual' check (source in ('manual', 'provider'))`)
    await query(`alter table tenant_billing_records add column if not exists provider text`)
    await query(`alter table tenant_billing_records add column if not exists provider_invoice_id text`)
    await query(`create index if not exists tenant_billing_records_lookup_idx on tenant_billing_records (tenant_id, due_at desc)`)
    await query(`create unique index if not exists tenant_billing_records_provider_invoice_unique on tenant_billing_records (provider, provider_invoice_id) where provider_invoice_id is not null and provider_invoice_id <> ''`)
    await query(`
      create table if not exists tenant_subscription_events (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        subscription_id text references tenant_subscriptions(id) on delete set null,
        action text not null,
        previous_state jsonb not null default '{}'::jsonb,
        new_state jsonb not null default '{}'::jsonb,
        reason text not null default '',
        actor_user_id text not null default '',
        source text not null default 'manual' check (source in ('manual', 'provider', 'system')),
        provider text,
        provider_event_id text,
        created_at timestamptz not null default now()
      )
    `)
    await query(`alter table tenant_subscription_events add column if not exists source text not null default 'manual' check (source in ('manual', 'provider', 'system'))`)
    await query(`alter table tenant_subscription_events drop constraint if exists tenant_subscription_events_source_check`)
    await query(`alter table tenant_subscription_events add constraint tenant_subscription_events_source_check check (source in ('manual', 'provider', 'system'))`)
    await query(`alter table tenant_subscription_events add column if not exists provider text`)
    await query(`alter table tenant_subscription_events add column if not exists provider_event_id text`)
    await query(`create index if not exists tenant_subscription_events_lookup_idx on tenant_subscription_events (tenant_id, created_at desc)`)
    await query(`update tenants set billing_enforcement_exempt = true, pricing_generation = 1 where pricing_generation = 0`)
    await query(`alter table tenants alter column pricing_generation set default 1`)
    await query(`
      insert into platform_plans (id, code, name, description, monthly_reference_price, yearly_reference_price, limits, features, trial_days)
      values
        ('plan_free', 'free', 'FREE', 'Organize sua operação com gestão manual dentro dos limites do plano.', 0, 0, '{"clients":20,"products":5,"ordersMonthly":15,"printers":1,"filaments":5,"goals":1}', '{"coreOperations":true,"marketplaces":false,"advancedReports":false,"manualPrinters":true,"agent":false,"team":false}', 0),
        ('plan_starter', 'starter', 'PRO', 'Conecte e automatize sua produção.', 19.90, 199.90, '{"users":8}', '{"coreOperations":true,"marketplaces":true,"advancedReports":true,"manualPrinters":true,"agent":true,"team":true,"prioritySupport":true}', 0)
      on conflict (code) do nothing
    `)
    await query(`update platform_plans set name = 'FREE', description = 'Organize sua operação com gestão manual dentro dos limites do plano.', monthly_reference_price = 0, yearly_reference_price = 0, limits = '{"clients":20,"products":5,"ordersMonthly":15,"printers":1,"filaments":5,"goals":1}'::jsonb, features = '{"coreOperations":true,"marketplaces":false,"advancedReports":false,"manualPrinters":true,"agent":false,"team":false}'::jsonb, trial_days = 0, yearly_enabled = false, active = true, updated_at = now() where code = 'free'`)
    await query(`update platform_plans set name = 'PRO', description = 'Conecte e automatize sua produção.', mercado_pago_monthly_plan_id = case when monthly_reference_price <> 19.90 then '' else mercado_pago_monthly_plan_id end, mercado_pago_yearly_plan_id = case when yearly_reference_price <> 199.90 then '' else mercado_pago_yearly_plan_id end, monthly_reference_price = 19.90, yearly_reference_price = 199.90, limits = '{"users":8}'::jsonb, features = '{"coreOperations":true,"marketplaces":true,"advancedReports":true,"manualPrinters":true,"agent":true,"team":true,"prioritySupport":true}'::jsonb, trial_days = 0, yearly_enabled = false, active = true, updated_at = now() where code = 'starter'`)
    await query(`update platform_plans set active = false, updated_at = now() where code in ('growth', 'scale')`)

    await query(`
      create table if not exists platform_super_admins (
        user_id ${platformAdminUserIdType} primary key references users(id) on delete cascade,
        email_hash text not null unique,
        status text not null default 'active',
        granted_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)

    await query(`
      create table if not exists platform_admin_audit_events (
        id bigserial primary key,
        actor_user_id ${platformAdminUserIdType} references users(id) on delete set null,
        action text not null,
        target_tenant_id text references tenants(id) on delete set null,
        target_resource text not null default '',
        target_resource_id text not null default '',
        reason text not null default '',
        ip_hash text not null default '',
        user_agent text not null default '',
        details jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now()
      )
    `)

    await query(`create index if not exists platform_admin_audit_events_created_at_idx on platform_admin_audit_events (created_at desc)`)
    await query(`create index if not exists platform_admin_audit_events_target_tenant_idx on platform_admin_audit_events (target_tenant_id, created_at desc)`)
    await query(`create table if not exists platform_admin_notifications (
      id bigserial primary key, recipient_id text not null, type text not null default 'support',
      severity text not null default 'info', title text not null, message text not null default '',
      entity_type text not null default '', entity_id text not null default '', dedupe_key text not null,
      read_at timestamptz, created_at timestamptz not null default now(),
      unique (recipient_id, dedupe_key)
    )`)
    await query(`create index if not exists platform_admin_notifications_recipient_idx on platform_admin_notifications (recipient_id, read_at, created_at desc)`)

    await query(`
      create table if not exists platform_data_access_requests (
        id text primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        requested_by ${platformAdminUserIdType} not null references users(id) on delete restrict,
        reason text not null,
        scope text not null default 'user_audit',
        status text not null default 'pending' check (status in ('pending', 'approved', 'expired', 'rejected')),
        verified_at timestamptz,
        expires_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)
    await query(`create index if not exists platform_data_access_requests_tenant_idx on platform_data_access_requests (tenant_id, created_at desc)`)

    // Exclusoes aguardam o prazo de arrependimento. A trilha separada nao tem
    // chaves para o tenant, para sobreviver ao descarte sem reter dados pessoais.
    await query(`
      create table if not exists tenant_deletion_requests (
        id text primary key,
        tenant_id text not null unique references tenants(id) on delete cascade,
        requested_by text not null,
        status text not null default 'pending' check (status in ('pending', 'cancelled')),
        requested_at timestamptz not null default now(),
        scheduled_for timestamptz not null,
        cancelled_at timestamptz,
        cancellation_reason text not null default '',
        evidence jsonb not null default '{}'::jsonb
      )
    `)
    await query(`create index if not exists tenant_deletion_requests_due_idx on tenant_deletion_requests (scheduled_for) where status = 'pending'`)
    await query(`
      create table if not exists platform_tenant_deletion_audit (
        id bigserial primary key,
        deletion_request_id text not null,
        event_type text not null,
        evidence jsonb not null default '{}'::jsonb,
        ip_hash text not null default '',
        user_agent text not null default '',
        created_at timestamptz not null default now()
      )
    `)
    await query(`create index if not exists platform_tenant_deletion_audit_request_idx on platform_tenant_deletion_audit (deletion_request_id, created_at desc)`)

    // ==================================================
    // REFRESH TOKENS
    // ==================================================

    await query(
      `
        create table if not exists refresh_tokens (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          user_id
            text
            not null,

          session_id
            text
            not null,

          token_hash
            text
            not null
            unique,

          expires_at
            timestamptz
            not null,

          revoked_at
            timestamptz,

          replaced_by_hash
            text,

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    await query(
      `
        create index if not exists
          refresh_tokens_session_idx
        on refresh_tokens (
          session_id
        )
      `
    )

    await query(
      `
        create index if not exists
          refresh_tokens_user_id_idx
        on refresh_tokens (
          user_id
        )
      `
    )

    // Only accounts predating the verification column are eligible for the legacy backfill.
    await query(`
      do $$
      begin
        if not exists (
          select 1 from pg_attribute
          where attrelid = 'users'::regclass and attname = 'email_verified_at' and not attisdropped
        ) then
          alter table users add column email_verified_at timestamptz;
          update users set email_verified_at = created_at where email_verified_at is null;
        end if;
      end $$
    `)

    await query(`
      create table if not exists auth_email_tokens (
        token_hash text primary key,
        user_id text not null,
        purpose text not null,
        expires_at timestamptz not null,
        consumed_at timestamptz,
        created_at timestamptz not null default now()
      )
    `)
    await query(`create index if not exists auth_email_tokens_active_idx on auth_email_tokens (user_id, purpose, expires_at) where consumed_at is null`)

    await query(`
      create table if not exists user_mfa (
        user_id text primary key,
        secret text not null,
        enabled boolean not null default false,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `)

    for (const columnDefinition of [
      "ip_masked text not null default ''",
      "device_label text not null default ''",
      "user_agent text not null default ''",
      'last_seen_at timestamptz not null default now()'
    ]) {
      await query(`alter table refresh_tokens add column if not exists ${columnDefinition}`)
    }

    // ==================================================
    // PRODUCTS
    // ==================================================

    await query(
      `
        create table if not exists products (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name text not null,

          subtitle text,

          sku text not null,

          category text,

          description text,

          printer text,

          price
            numeric(12,2)
            not null
            default 0,

          weight
            numeric(12,2)
            not null
            default 0,

          print_time text,

          layer_height
            numeric(6,3)
            not null
            default 0,

          infill
            numeric(6,2)
            not null
            default 0,

          dimensions text,

          print_file_name
            text
            not null
            default '',

          print_file_format
            text
            not null
            default '',

          print_file_hash
            text
            not null
            default '',

          print_file_size_bytes
            bigint
            not null
            default 0,

          print_file_storage_key
            text
            not null
            default '',

          print_profile
            jsonb
            not null
            default '{}'::jsonb,

          compatibility
            jsonb
            not null
            default '{}'::jsonb,

          validation_status
            text
            not null
            default 'needs_validation',

          validation_message
            text
            not null
            default '',

          filament text,

          filament_color text,

          packaging_cost
            numeric(12,2)
            not null
            default 0,

          additional_materials_cost
            numeric(12,2)
            not null
            default 0,

          labor_cost
            numeric(12,2)
            not null
            default 0,

          energy_enabled
            boolean
            not null
            default true,

          marketplace_fee
            numeric(8,2)
            not null
            default 0,

          desired_margin
            numeric(8,2)
            not null
            default 0,

          cost
            numeric(12,2)
            not null
            default 0,

          profit
            numeric(12,2)
            not null
            default 0,

          margin
            numeric(12,2)
            not null
            default 0,

          status
            text
            not null
            default 'Ativo',

          thumb
            text
            not null
            default 'vase',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            sku
          )
        )
      `
    )

    const productColumns = [
      'description text',

      'printer text',

      'layer_height numeric(6,3) not null default 0',

      'infill numeric(6,2) not null default 0',

      'dimensions text',

      "print_file_name text not null default ''",

      "print_file_format text not null default ''",

      "print_file_hash text not null default ''",

      'print_file_size_bytes bigint not null default 0',

      "print_file_storage_key text not null default ''",

      "print_profile jsonb not null default '{}'::jsonb",

      "compatibility jsonb not null default '{}'::jsonb",

      "validation_status text not null default 'needs_validation'",

      "validation_message text not null default ''",

      'printer_id bigint',

      'filament_id bigint',

      'packaging_cost numeric(12,2) not null default 0',

      'additional_materials_cost numeric(12,2) not null default 0',

      'labor_cost numeric(12,2) not null default 0',

      'energy_enabled boolean not null default true',

      'marketplace_fee numeric(8,2) not null default 0',

      'desired_margin numeric(8,2) not null default 0',

      "cost_breakdown jsonb not null default '{}'::jsonb"
    ]

    for (
      const column
      of productColumns
    ) {
      await query(
        `
          alter table products
          add column if not exists
            ${column}
        `
      )
    }

    // ==================================================
    // CLIENTS
    // ==================================================

    await query(
      `
        create table if not exists clients (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null,

          email
            text
            not null
            default 'nao-informado',

          phone
            text
            not null
            default 'nao-informado',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now()
        )
      `
    )

    await query(
      `
        alter table clients
        add column if not exists
          name_hash text
      `
    )

    for (const column of [
      "client_type text not null default 'Pessoa Fisica'",
      "document text not null default ''",
      "document_hash text",
      "zip text not null default ''",
      "address text not null default ''",
      "address_number text not null default ''",
      "complement text not null default ''",
      "district text not null default ''",
      "city text not null default ''",
      "state text not null default ''",
      "origin text not null default 'Outro'",
      "notes text not null default ''",
      "tags text not null default ''",
      "status text not null default 'active'"
    ]) {
      await query(`alter table clients add column if not exists ${column}`)
    }

    await query(`create index if not exists clients_tenant_document_hash_idx on clients (tenant_id, document_hash)`)

    await query(
      `
        create index if not exists
          clients_tenant_name_hash_idx
        on clients (
          tenant_id,
          name_hash
        )
      `
    )

    // ==================================================
    // MARKETPLACES
    // ==================================================

    await query(
      `
        create table if not exists marketplaces (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null,

          short
            text
            not null
            default '',

          color
            text
            not null
            default '#1768f2',

          commission
            numeric(8,2)
            not null
            default 0,

          fixed
            numeric(12,2)
            not null
            default 0,

          financial
            numeric(8,2)
            not null
            default 0,

          ads
            numeric(8,2)
            not null
            default 0,

          others
            numeric(8,2)
            not null
            default 0,

          active
            boolean
            not null
            default true,

          created_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            name
          )
        )
      `
    )

    await query(
      `
        alter table marketplaces
        add column if not exists
          platform
          text
          not null
          default 'custom'
      `
    )

    await query(
      `
        alter table marketplaces
        add column if not exists
          connection_status
          text
          not null
          default 'manual'
      `
    )

    // ==================================================
    // MARKETPLACE INTEGRATIONS
    // ==================================================

    await query(
      `
        create table if not exists marketplace_integrations (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          marketplace_id
            bigint
            references marketplaces(id)
            on delete set null,

          platform
            text
            not null,

          connection_name
            text
            not null
            default '',

          account_external_id
            text
            not null
            default '',

          account_external_id_hash
            text
            not null
            default '',

          access_token
            text
            not null
            default '',

          refresh_token
            text
            not null
            default '',

          token_expires_at
            timestamptz,

          status
            text
            not null
            default 'pending',

          scopes
            text
            not null
            default '',

          last_sync_at
            timestamptz,

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            platform,
            account_external_id_hash
          )
        )
      `
    )

    await query(
      `
        create index if not exists
          marketplace_integrations_lookup_idx

        on marketplace_integrations (
          platform,
          account_external_id_hash
        )
      `
    )

    await query(`
      alter table marketplace_integrations
      add column if not exists last_error text not null default ''
    `)

    // ==================================================
    // TRACKED SALES
    // ==================================================

    await query(
      `
        create table if not exists tracked_sales (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          integration_id
            bigint
            references marketplace_integrations(id)
            on delete set null,

          marketplace_id
            bigint
            references marketplaces(id)
            on delete set null,

          platform
            text
            not null,

          external_order_id
            text
            not null
            default '',

          external_order_hash
            text
            not null
            default '',

          line_key
            text
            not null
            default 'default',

          external_sku
            text
            not null
            default '',

          external_sku_hash
            text
            not null
            default '',

          product_name
            text
            not null
            default '',

          quantity
            integer
            not null
            default 1,

          gross
            numeric(12,2)
            not null
            default 0,

          marketplace_fee
            numeric(12,2)
            not null
            default 0,

          shipping
            numeric(12,2)
            not null
            default 0,

          net
            numeric(12,2)
            not null
            default 0,

          cost
            numeric(12,2)
            not null
            default 0,

          profit
            numeric(12,2)
            not null
            default 0,

          status
            text
            not null
            default 'received',

          requires_review
            boolean
            not null
            default false,

          review_reason
            text
            not null
            default '',

          last_synced_at
            timestamptz,

          sold_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            platform,
            external_order_hash
          )
        )
      `
    )

    for (
      const columnDefinition of [
        "external_sku text not null default ''",
        "external_sku_hash text not null default ''",
        "line_key text not null default 'default'",
        "product_name text not null default ''",
        'quantity integer not null default 1',
        'requires_review boolean not null default false',
        "review_reason text not null default ''",
        'last_synced_at timestamptz',
        "fee_breakdown jsonb not null default '{}'::jsonb"
      ]
    ) {
      await query(
        `
          alter table tracked_sales
          add column if not exists ${columnDefinition}
        `
      )
    }

    // ==================================================
    // MARKETPLACE PRODUCT LINKS
    // ==================================================

    await query(
      `
        create table if not exists marketplace_product_links (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          integration_id
            bigint
            references marketplace_integrations(id)
            on delete cascade,

          marketplace_id
            bigint
            references marketplaces(id)
            on delete cascade,

          platform
            text
            not null
            default '',

          external_sku
            text
            not null
            default '',

          external_sku_hash
            text
            not null
            default '',

          external_name
            text
            not null
            default '',

          product_id
            bigint
            not null
            references products(id)
            on delete cascade,

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            platform,
            external_sku_hash
          )
        )
      `
    )
    await query(`
      do $$
      declare constraint_row record;
      begin
        for constraint_row in
          select conname from pg_constraint
           where conrelid = 'tracked_sales'::regclass
             and contype = 'u'
             and (
               pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, platform, external_order_hash)'
               or pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, integration_id, platform, external_order_hash)'
             )
        loop
          execute format('alter table tracked_sales drop constraint %I', constraint_row.conname);
        end loop;
      end $$;
    `)
    await query(`
      do $$
      begin
        if not exists (select 1 from pg_constraint where conname = 'tracked_sales_tenant_integration_order_key') then
          alter table tracked_sales add constraint tracked_sales_tenant_integration_order_key unique (tenant_id, integration_id, platform, external_order_hash, line_key);
        end if;
      end $$;
    `)
    await query(`
      do $$
      declare constraint_row record;
      begin
        for constraint_row in
          select conname from pg_constraint
           where conrelid = 'marketplace_product_links'::regclass
             and contype = 'u'
             and pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, platform, external_sku_hash)'
        loop
          execute format('alter table marketplace_product_links drop constraint %I', constraint_row.conname);
        end loop;
        if not exists (select 1 from pg_constraint where conname = 'marketplace_product_links_tenant_integration_sku_key') then
          alter table marketplace_product_links add constraint marketplace_product_links_tenant_integration_sku_key unique (tenant_id, integration_id, platform, external_sku_hash);
        end if;
      end $$;
    `)

    // ==================================================
    // MARKETPLACE WEBHOOK EVENTS
    // ==================================================

    await query(
      `
        create table if not exists marketplace_webhook_events (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          integration_id
            bigint
            references marketplace_integrations(id)
            on delete set null,

          platform
            text
            not null,

          event_type
            text
            not null
            default '',

          external_order_id
            text
            not null
            default '',

          event_hash
            text
            not null
            default '',

          payload
            text
            not null
            default '',

          status
            text
            not null
            default 'received',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now()
        )
      `
    )
    await query(`alter table marketplace_webhook_events add column if not exists updated_at timestamptz not null default now()`)
    await query(`alter table marketplace_webhook_events add column if not exists event_hash text not null default ''`)
    await query(`update marketplace_webhook_events set event_hash = 'legacy-' || id::text where event_hash = ''`)
    await query(`create unique index if not exists marketplace_webhook_events_dedupe_idx on marketplace_webhook_events (tenant_id, integration_id, event_hash)`)

    // ==================================================
    // ORDERS
    // ==================================================

    await query(
      `
        create table if not exists orders (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          external_id
            text
            not null,

          order_date
            date
            not null,

          client_id
            bigint
            references clients(id)
            on delete set null,

          marketplace_id
            bigint
            references marketplaces(id)
            on delete set null,

          product_id
            bigint
            references products(id)
            on delete set null,

          product_name
            text
            not null
            default '',

          quantity
            integer
            not null
            default 1,

          gross
            numeric(12,2)
            not null
            default 0,

          fee
            numeric(12,2)
            not null
            default 0,

          shipping
            numeric(12,2)
            not null
            default 0,

          net
            numeric(12,2)
            not null
            default 0,

          profit
            numeric(12,2)
            not null
            default 0,

          status
            text
            not null
            default 'Novo',

          created_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            external_id
          )
        )
      `
    )

    // ==================================================
    // PRINT JOBS / FILA DE IMPRESSAO
    // ==================================================

    await query(
      `
        create table if not exists print_jobs (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          order_id
            bigint
            references orders(id)
            on delete cascade,

          tracked_sale_id
            bigint
            references tracked_sales(id)
            on delete set null,

          product_id
            bigint
            references products(id)
            on delete set null,

          printer_id
            bigint,

          agent_printer_id
            bigint,

          source
            text
            not null
            default 'manual',

          title
            text
            not null
            default '',

          quantity
            integer
            not null
            default 1,

          priority
            integer
            not null
            default 0,

          status
            text
            not null
            default 'queued',

          notes
            text
            not null
            default '',

          scheduled_at
            timestamptz,

          started_at
            timestamptz,

          completed_at
            timestamptz,

          cancelled_at
            timestamptz,

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now()
        )
      `
    )

    await query(
      `
        create index if not exists
          print_jobs_printer_queue_idx

        on print_jobs (
          tenant_id,
          printer_id,
          status,
          priority desc,
          created_at asc
        )
      `
    )

    await query(
      `
        create index if not exists
          print_jobs_order_idx

        on print_jobs (
          tenant_id,
          order_id
        )
      `
    )

    await query(
      `
        create index if not exists
          print_jobs_tracked_sale_idx

        on print_jobs (
          tenant_id,
          tracked_sale_id
        )

      `
    )

    // ==================================================
    // EXPENSES
    // ==================================================

    await query(
      `
        create table if not exists expenses (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          description
            text
            not null,

          category
            text
            not null
            default 'Outros',

          supplier
            text
            not null
            default '',

          amount
            numeric(12,2)
            not null
            default 0,

          expense_date
            date
            not null,

          payment
            text
            not null
            default '',

          recurrence
            text
            not null
            default 'Nao recorrente',

          status
            text
            not null
            default 'Pago',

          next_due_date
            date,

          notes
            text
            not null
            default '',

          recurrence_parent_id
            bigint
            references expenses(id)
            on delete set null,

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    await query(`alter table expenses add column if not exists notes text not null default ''`)
    await query(`alter table expenses add column if not exists recurrence_parent_id bigint references expenses(id) on delete set null`)
    await query(`create unique index if not exists expenses_recurrence_once_idx on expenses (tenant_id, recurrence_parent_id, expense_date) where recurrence_parent_id is not null`)

    // ==================================================
    // FILAMENTS
    // ==================================================

    await query(
      `
        create table if not exists filaments (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null,

          maker
            text
            not null
            default '',

          material
            text
            not null
            default '',

          type
            text
            not null
            default '',

          color
            text
            not null
            default '',

          color_hex
            text
            not null
            default '#ccd3df',

          initial_weight
            numeric(12,2)
            not null
            default 0,

          remaining_weight
            numeric(12,2)
            not null
            default 0,

          min_stock_weight
            numeric(12,2)
            not null
            default 300,

          cost
            numeric(12,2)
            not null
            default 0,

          supplier
            text
            not null
            default '',

          purchase_date
            date,

          status
            text
            not null
            default 'Em estoque',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            name
          )
        )
      `
    )

    // ==================================================
    // PRINTERS
    // ==================================================
    //
    // Esta tabela representa o cadastro da impressora
    // dentro do Filamind.
    //
    // Ela NÃO guarda credenciais técnicas.
    // ==================================================

    await query(
      `
        create table if not exists printers (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null,

          code
            text
            not null,

          maker
            text
            not null
            default '',

          model
            text
            not null
            default '',

          acquired_at
            date,

          power_w
            numeric(12,2)
            not null
            default 0,

          accumulated_hours
            numeric(12,2)
            not null
            default 0,

          status
            text
            not null
            default 'Disponivel',

          last_maintenance_at
            date,

          serial
            text
            not null
            default '',

          location
            text
            not null
            default '',

          volume
            text
            not null
            default '',

          default_filament
            text
            not null
            default '',

          nozzle_mm
            numeric(6,3)
            not null
            default 0,

          supported_materials
            text
            not null
            default '',

          min_layer_height
            numeric(6,3)
            not null
            default 0,

          max_layer_height
            numeric(6,3)
            not null
            default 0,

          agent_id
            bigint,

          agent_printer_id
            bigint,

          agent_connection_key
            text
            not null
            default '',

          agent_protocol
            text
            not null
            default '',

          agent_connection_type
            text
            not null
            default '',

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            code
          )
        )
      `
    )

    const printerAgentColumns = [
      'agent_id bigint',

      'agent_printer_id bigint',

      "agent_connection_key text not null default ''",

      "agent_protocol text not null default ''",

      "agent_connection_type text not null default ''",

      'nozzle_mm numeric(6,3) not null default 0',

      "supported_materials text not null default ''",

      'min_layer_height numeric(6,3) not null default 0',

      'max_layer_height numeric(6,3) not null default 0'
    ]

    for (
      const column
      of printerAgentColumns
    ) {
      await query(
        `
          alter table printers
          add column if not exists
            ${column}
        `
      )
    }

    // ==================================================
    // AGENTS
    // ==================================================

    await query(
      `
        create table if not exists agents (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null
            default '',

          machine_name
            text
            not null,

          platform
            text
            not null
            default '',

          architecture
            text
            not null
            default '',

          agent_version
            text
            not null
            default '',

          status
            text
            not null
            default 'offline',

          last_seen_at
            timestamptz,

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            machine_name
          )
        )
      `
    )

    await query(
      `
        alter table agents
        add column if not exists
          secret_hash text
      `
    )

    // ==================================================
    // AGENT PAIRING CODES
    // ==================================================

    await query(
      `
        create table if not exists agent_pairing_codes (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          code_hash
            text
            not null,

          expires_at
            timestamptz
            not null,

          used_at
            timestamptz,

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    // ==================================================
    // AGENT COMMANDS
    // ==================================================

    await query(
      `
        create table if not exists agent_commands (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          agent_id
            bigint
            not null
            references agents(id)
            on delete cascade,

          command
            text
            not null,

          payload
            jsonb
            not null
            default '{}'::jsonb,

          status
            text
            not null
            default 'pending',

          result
            jsonb,

          created_at
            timestamptz
            not null
            default now(),

          started_at
            timestamptz,

          accepted_at
            timestamptz,

          lease_expires_at
            timestamptz,

          attempt
            integer
            not null
            default 0,

          completed_at
            timestamptz
        )
      `
    )

     // ==================================================
    // IMPRESSORAS CONECTADAS AOS AGENTS
    // ==================================================
    //
    // Esta tabela representa a associação técnica:
    //
    // Tenant
    //   ↓
    // Agent
    //   ↓
    // Impressora física
    //
    //
    // printer_id:
    //   referência opcional ao cadastro normal
    //   da impressora em "printers".
    //
    // connection_key:
    //   identificação técnica criada pelo Agent.
    //
    // Exemplos:
    //
    // bambu:01P00A123456
    //
    // moonraker:192.168.1.20:7125
    //
    // marlin:COM3
    //
    //
    // IMPORTANTE:
    //
    // Nenhuma senha, LAN Access Code ou token
    // deve ser salvo nesta tabela.
    // ==================================================

    await query(
      `
        create table if not exists agent_printers (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          agent_id
            bigint
            not null
            references agents(id)
            on delete cascade,

          printer_id
            bigint
            references printers(id)
            on delete set null,

          connection_key
            text
            not null,

          protocol
            text
            not null,

          connection_type
            text
            not null
            default '',

          name
            text
            not null
            default '',

          manufacturer
            text
            not null
            default '',

          model
            text
            not null
            default '',

          serial
            text
            not null
            default '',

          ip
            text
            not null
            default '',

          port
            text
            not null
            default '',

          status
            text
            not null
            default 'disconnected',

                  last_error
            text
            not null
            default '',

          last_connection_error
            text
            not null
            default '',

          last_operation_error
            text
            not null
            default '',

          metadata
            jsonb
            not null
            default '{}'::jsonb,

          last_status
            jsonb
            not null
            default '{}'::jsonb,

          connected_at
            timestamptz,

          disconnected_at
            timestamptz,

          last_seen_at
            timestamptz,

          created_at
            timestamptz
            not null
            default now(),

          updated_at
            timestamptz
            not null
            default now(),

          unique (
            tenant_id,
            agent_id,
            connection_key
          )
        )
      `
    )

    // ==================================================
    // MIGRAÇÃO PARA BANCOS JÁ EXISTENTES
    // ==================================================
    //
    // create table if not exists NÃO altera uma tabela
    // que já existe.
    //
    // Portanto precisamos garantir que instalações antigas
    // também recebam a coluna last_status.
    // ==================================================

    await query(
      `
        alter table agent_printers
        add column if not exists
          last_status
          jsonb
          not null
          default '{}'::jsonb
      `
    )

    // ==================================================
    // ÍNDICES ESPECÍFICOS DE AGENT_PRINTERS
    // ==================================================

    await query(
      `
        create index if not exists
          agent_printers_agent_idx

        on agent_printers (
          tenant_id,
          agent_id
        )
      `
    )

    await query(
      `
        create index if not exists
          agent_printers_printer_idx

        on agent_printers (
          tenant_id,
          printer_id
        )
      `
    )

    await query(
      `
        create index if not exists
          agent_printers_serial_idx

        on agent_printers (
          tenant_id,
          serial
        )
      `
    )

    await query(
      `
        create index if not exists
          agent_printers_status_idx

        on agent_printers (
          tenant_id,
          status
        )
      `
    )

    await query(`create index if not exists agents_tenant_status_idx on agents (tenant_id, status)`)

        // ==================================================
    // ERROS DA IMPRESSORA
    // ==================================================

    await query(
      `
        alter table agent_printers
        add column if not exists
          last_connection_error
          text
          not null
          default ''
      `
    )

    await query(
      `
        alter table agent_printers
        add column if not exists
          last_operation_error
          text
          not null
          default ''
      `
    )

    // ==================================================
    // GOALS
    // ==================================================

    await query(
      `
        create table if not exists goals (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null,

          current_value
            numeric(12,2)
            not null
            default 0,

          target_value
            numeric(12,2)
            not null
            default 0,

          color
            text
            not null
            default '#1768f2',

          icon
            text
            not null
            default 'target',

          period_start
            date
            not null,

          period_end
            date
            not null,

          status
            text
            not null
            default 'Ativa',

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    // ==================================================
    // COMPANY SETTINGS
    // ==================================================

    await query(
      `
        create table if not exists company_settings (
          tenant_id
            text
            primary key
            references tenants(id)
            on delete cascade,

          name
            text
            not null
            default '',

          document
            text
            not null
            default '',

          phone
            text
            not null
            default '',

          email
            text
            not null
            default '',

          address
            text
            not null
            default '',

          district
            text
            not null
            default '',

          city
            text
            not null
            default '',

          state
            text
            not null
            default '',

          zip
            text
            not null
            default '',

          country
            text
            not null
            default 'Brasil',

          currency
            text
            not null
            default 'Real (R$)',

          timezone
            text
            not null
            default '(GMT-03:00) Brasilia',

          kwh
            numeric(12,4)
            not null
            default 0,

          updated_at
            timestamptz
            not null
            default now()
        )
      `
    )


    for (const column of [
      "delivery_tracking_code text not null default ''",
      'packed_at timestamptz',
      'shipped_at timestamptz',
      'delivered_at timestamptz',
      "sales_channel text not null default 'marketplace'"
    ]) {
      await query(`alter table orders add column if not exists ${column}`)
    }

    await query(`update orders o set sales_channel = 'direct' from marketplaces m where o.marketplace_id = m.id and o.tenant_id = m.tenant_id and lower(m.name) = 'manual' and o.sales_channel = 'marketplace'`)

    await query(`alter table company_settings add column if not exists preferences jsonb not null default '{}'::jsonb`)

    await query(`alter table goals add column if not exists goal_type text not null default 'revenue'`)

    await query(`create table if not exists tenant_audit_requests (
      id text primary key, tenant_id text not null references tenants(id) on delete cascade,
      requested_by text not null, reviewed_by text, reason text not null, scope jsonb not null default '{}'::jsonb,
      status text not null default 'pending' check (status in ('pending','under_review','approved','rejected','cancelled','closed','expired')),
      review_reason text not null default '', expires_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    )`)
    await query(`create index if not exists tenant_audit_requests_tenant_idx on tenant_audit_requests (tenant_id, created_at desc)`)
    await query(`create table if not exists support_protocol_registry (
      protocol_number varchar(16) primary key check (protocol_number ~ '^[1-9][0-9]{15}$'),
      request_id text not null unique,
      issued_at timestamptz not null default now()
    )`)
    await withPlatformAdmin((client) => client.query(`do $$
      declare
        target record;
        candidate text;
        inserted integer;
      begin
        for target in
          select request.id, request.created_at
            from tenant_audit_requests request
           where not exists (select 1 from support_protocol_registry protocol where protocol.request_id = request.id)
           order by request.created_at, request.id
        loop
          loop
            candidate := (1 + floor(random() * 9))::int::text
              || lpad(floor(random() * 1000000000000000)::numeric::text, 15, '0');
            insert into support_protocol_registry (protocol_number, request_id, issued_at)
            values (candidate, target.id, coalesce(target.created_at, now()))
            on conflict do nothing;
            get diagnostics inserted = row_count;
            exit when inserted = 1;
          end loop;
        end loop;
      end $$`))
    await query(`create table if not exists tenant_audit_request_messages (
      id bigserial primary key, tenant_id text not null references tenants(id) on delete cascade,
      request_id text not null references tenant_audit_requests(id) on delete cascade,
      sender_type text not null check (sender_type in ('owner','superadmin')), sender_id text not null,
      body text not null check (char_length(body) between 1 and 1000), created_at timestamptz not null default now()
    )`)
    await query(`create index if not exists tenant_audit_request_messages_request_idx on tenant_audit_request_messages (request_id, created_at)`)
    await query(`alter table tenant_audit_requests add column if not exists chat_opened_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists chat_closed_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists subject text not null default ''`)
    await query(`alter table tenant_audit_requests add column if not exists category text not null default 'audit'`)
    await query(`alter table tenant_audit_requests add column if not exists priority text not null default 'normal'`)
    await query(`alter table tenant_audit_requests add column if not exists requester_role text not null default ''`)
    await query(`alter table tenant_audit_requests add column if not exists request_kind text not null default 'support'`)
    await query(`alter table tenant_audit_requests add column if not exists privacy_right text not null default ''`)
    await query(`alter table tenant_audit_requests add column if not exists due_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists responsible_id text`)
    await query(`alter table tenant_audit_requests add column if not exists privacy_anonymized_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists chat_assigned_to text`)
    await query(`alter table tenant_audit_requests add column if not exists chat_assigned_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_status text not null default 'new'`)
    await query(`alter table tenant_audit_requests add column if not exists support_tags jsonb not null default '[]'::jsonb`)
    await query(`alter table tenant_audit_requests add column if not exists support_first_response_due_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_resolution_due_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_resolved_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_reopened_at timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_snoozed_until timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_reopen_until timestamptz`)
    await query(`alter table tenant_audit_requests add column if not exists support_parent_request_id text`)
    await query(`create index if not exists tenant_audit_requests_chat_assigned_idx on tenant_audit_requests (chat_assigned_to, updated_at desc)`)
    await query(`create index if not exists tenant_audit_requests_support_parent_idx on tenant_audit_requests (support_parent_request_id, created_at desc)`)
    await query(`
      create table if not exists platform_chat_collaborators (
        request_id text not null references tenant_audit_requests(id) on delete cascade,
        user_id text not null,
        added_by text not null,
        created_at timestamptz not null default now(),
        primary key (request_id, user_id)
      )
    `)
    await query(`create index if not exists platform_chat_collaborators_user_idx on platform_chat_collaborators (user_id, request_id)`)
    await query(`
      create table if not exists tenant_audit_request_attachments (
        id text primary key, tenant_id text not null, request_id text not null references tenant_audit_requests(id) on delete cascade,
        uploader_type text not null check (uploader_type in ('requester','superadmin')), uploader_id text not null,
        original_name text not null, storage_key text not null unique, mime_type text not null, size_bytes integer not null,
        expires_at timestamptz not null, created_at timestamptz not null default now(), deleted_at timestamptz
      )
    `)
    await query(`create index if not exists tenant_audit_request_attachments_request_idx on tenant_audit_request_attachments (request_id, created_at desc)`)
    await query(`create table if not exists platform_support_macros (
      id text primary key, name text not null unique, body text not null,
      category text not null default 'general', active boolean not null default true,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    )`)
    await query(`
      create table if not exists platform_support_sla_rules (
        id text primary key, category text not null default '*', priority text not null default '*',
        first_response_minutes integer not null check (first_response_minutes > 0),
        resolution_minutes integer not null check (resolution_minutes > 0), active boolean not null default true,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
        unique (category, priority)
      )
    `)
    await query(`insert into platform_support_sla_rules (id, category, priority, first_response_minutes, resolution_minutes) values
      ('sla-default-low', '*', 'low', 1440, 10080),
      ('sla-default-normal', '*', 'normal', 480, 10080),
      ('sla-default-high', '*', 'high', 240, 4320)
      on conflict (category, priority) do nothing`)
    await query(`insert into platform_support_macros (id, name, body, category) values
      ('macro-login', 'Problema de login', 'Vamos verificar o acesso a sua conta. Por favor, confirme o horario aproximado da falha e a mensagem exibida.', 'account'),
      ('macro-integration', 'Falha de integracao', 'Vamos analisar a integracao informada. Envie, por favor, o protocolo e o horario aproximado do erro.', 'integration'),
      ('macro-analysis', 'Pedido em analise', 'Sua solicitacao esta em analise pela equipe responsavel. Atualizaremos este protocolo assim que houver uma conclusao.', 'general'),
      ('macro-more-data', 'Solicitar dados', 'Para continuarmos a analise, precisamos de algumas informacoes adicionais sobre o ocorrido.', 'general'),
      ('macro-close', 'Confirmar encerramento', 'A solicitacao foi resolvida. Se precisar de algo relacionado ao mesmo assunto, responda antes do encerramento definitivo.', 'general'),
      ('macro-lgpd-export', 'Orientacao LGPD', 'A solicitacao relacionada a dados pessoais sera tratada dentro do protocolo e do prazo legal aplicavel.', 'privacy')
      on conflict (name) do nothing`)
    await query(`alter table tenant_audit_request_messages add column if not exists visibility text not null default 'public'`)
    await withPlatformAdmin((client) => client.query(`update tenant_audit_requests
       set support_resolved_at = coalesce(support_resolved_at, updated_at, now()),
           support_reopen_until = coalesce(support_reopen_until, coalesce(support_resolved_at, updated_at, now()) + ($1::int * interval '1 day'))
     where request_kind = 'support' and support_status = 'resolved'`, [supportReopenWindowDays]))
    await withPlatformAdmin((client) => client.query(`update tenant_audit_requests
       set support_status = case
         when status = 'pending' then 'new'
         when status in ('closed', 'cancelled', 'expired') then 'resolved'
         else 'in_progress'
       end
     where support_status is null or support_status not in ('new','in_progress','waiting_customer','waiting_internal','resolved','reopened')`))
    await query(`do $$ begin
      if exists (select 1 from pg_constraint where conname = 'tenant_audit_requests_support_status_check' and conrelid = 'tenant_audit_requests'::regclass) then
        alter table tenant_audit_requests drop constraint tenant_audit_requests_support_status_check;
      end if;
      alter table tenant_audit_requests add constraint tenant_audit_requests_support_status_check check (support_status in ('new','in_progress','waiting_customer','waiting_internal','resolved','reopened'));
      if not exists (select 1 from pg_constraint where conname = 'tenant_audit_request_messages_visibility_check' and conrelid = 'tenant_audit_request_messages'::regclass) then
        alter table tenant_audit_request_messages add constraint tenant_audit_request_messages_visibility_check check (visibility in ('public','internal'));
      end if;
    end $$`)
    await withPlatformAdmin((client) => client.query(`update tenant_audit_requests set request_kind = 'privacy' where category = 'privacy' and request_kind <> 'privacy'`))
    await query(`do $$ begin
      if not exists (select 1 from pg_constraint where conname = 'tenant_audit_requests_request_kind_check' and conrelid = 'tenant_audit_requests'::regclass) then
        alter table tenant_audit_requests add constraint tenant_audit_requests_request_kind_check check (request_kind in ('support', 'privacy'));
      end if;
      if not exists (select 1 from pg_constraint where conname = 'tenant_audit_requests_privacy_right_check' and conrelid = 'tenant_audit_requests'::regclass) then
        alter table tenant_audit_requests add constraint tenant_audit_requests_privacy_right_check check (privacy_right in ('', 'access', 'correction', 'deletion', 'opposition', 'portability', 'sharing'));
      end if;
    end $$`)
    await query(`do $$
      begin
        if exists (
          select 1 from pg_constraint
          where conname = 'tenant_audit_request_messages_sender_type_check'
            and conrelid = 'tenant_audit_request_messages'::regclass
            and pg_get_constraintdef(oid) not like '%requester%'
        ) then
          alter table tenant_audit_request_messages drop constraint tenant_audit_request_messages_sender_type_check;
        end if;
        if not exists (
          select 1 from pg_constraint
          where conname = 'tenant_audit_request_messages_sender_type_check'
            and conrelid = 'tenant_audit_request_messages'::regclass
        ) then
          alter table tenant_audit_request_messages add constraint tenant_audit_request_messages_sender_type_check check (sender_type in ('owner','requester','superadmin'));
        end if;
      end $$`)

    // ==================================================
    // CALCULATOR SIMULATIONS
    // ==================================================

    await query(
      `
        create table if not exists calculator_simulations (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          name
            text
            not null
            default 'Simulacao sem nome',

          price_per_kg
            numeric(12,2)
            not null
            default 0,

          weight
            numeric(12,2)
            not null
            default 0,

          duration_minutes
            integer
            not null
            default 0,

          energy_enabled
            boolean
            not null
            default true,

          energy_rate
            numeric(12,4)
            not null
            default 0,

          watts
            numeric(12,2)
            not null
            default 0,

          margin
            numeric(12,2)
            not null
            default 0,

          direct_cost
            numeric(12,2)
            not null
            default 0,

          suggested_price
            numeric(12,2)
            not null
            default 0,

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )
    await query(`alter table calculator_simulations add column if not exists created_by text`)
    await query(`alter table calculator_simulations add column if not exists snapshot jsonb not null default '{}'::jsonb`)
    await query(`create index if not exists calculator_simulations_lookup_idx on calculator_simulations (tenant_id, created_at desc)`)

    await query(`alter table filaments add column if not exists min_stock_weight numeric(12,2) not null default 300`)

    // ==================================================
    // EXPORT HISTORY
    // ==================================================

    await query(
      `
        create table if not exists export_history (
          id bigserial primary key,

          tenant_id
            text
            not null
            references tenants(id)
            on delete cascade,

          file_name
            text
            not null,

          export_type
            text
            not null,

          file_format
            text
            not null,

          period_start
            date,

          period_end
            date,

          record_count
            integer
            not null
            default 0,

          status
            text
            not null
            default 'Concluido',

          created_at
            timestamptz
            not null
            default now()
        )
      `
    )

    // ==================================================
    // EVENTOS OPERACIONAIS
    // ==================================================

    await query(
      `
        create table if not exists operational_notifications (
          id bigserial primary key,
          tenant_id text not null references tenants(id) on delete cascade,
          recipient_id text,
          type text not null default 'system',
          severity text not null default 'info',
          title text not null,
          message text not null default '',
          entity_type text not null default '',
          entity_id text not null default '',
          dedupe_key text,
          read_at timestamptz,
          created_at timestamptz not null default now(),
          unique (tenant_id, dedupe_key)
        )
      `
    )
    await query(`alter table operational_notifications add column if not exists recipient_id text`)
    await query(`create index if not exists operational_notifications_recipient_idx on operational_notifications (tenant_id, recipient_id, created_at desc)`)

    await query(`
      create table if not exists financial_history (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        resource text not null check (resource in ('products', 'filaments', 'printers', 'marketplaces')),
        resource_id text not null,
        snapshot jsonb not null default '{}'::jsonb,
        source text not null default 'resource',
        created_at timestamptz not null default now()
      )
    `)

    await query(`create index if not exists financial_history_lookup_idx on financial_history (tenant_id, resource, resource_id, created_at desc)`)

    // O historico de backup e global da plataforma. Ele nao contem o arquivo,
    // caminho, credenciais ou conteudo do banco; serve apenas para monitoramento.
    await query(`
      create table if not exists backup_runs (
        id bigserial primary key,
        status text not null check (status in ('success', 'failed')),
        size_bytes bigint,
        error_message text not null default '',
        started_at timestamptz not null default now(),
        completed_at timestamptz
      )
    `)
    await query(`create index if not exists backup_runs_started_idx on backup_runs (started_at desc)`)

    await query(`
      create table if not exists inventory_movements (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        resource text not null check (resource in ('filaments', 'products')),
        resource_id bigint not null,
        movement_type text not null check (movement_type in ('in', 'out', 'adjustment')),
        quantity numeric(12,2) not null check (quantity > 0),
        previous_quantity numeric(12,2) not null check (previous_quantity >= 0),
        resulting_quantity numeric(12,2) not null check (resulting_quantity >= 0),
        reason text not null default '',
        created_by text,
        created_at timestamptz not null default now()
      )
    `)
    await query(`alter table inventory_movements drop constraint if exists inventory_movements_resource_check`)
    await query(`alter table inventory_movements add constraint inventory_movements_resource_check check (resource in ('filaments', 'products'))`)
    await query(`
      create table if not exists product_inventory (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        product_id bigint not null references products(id) on delete cascade,
        quantity numeric(12,2) not null default 0 check (quantity >= 0),
        reserved_quantity numeric(12,2) not null default 0 check (reserved_quantity >= 0 and reserved_quantity <= quantity),
        status text not null default 'Disponivel' check (status in ('Disponivel', 'Reservado', 'Esgotado')),
        updated_at timestamptz not null default now(),
        unique (tenant_id, product_id)
      )
    `)
    await query(`create index if not exists product_inventory_tenant_status_idx on product_inventory (tenant_id, status, updated_at desc)`)
    await query(`create index if not exists inventory_movements_lookup_idx on inventory_movements (tenant_id, resource, resource_id, created_at desc)`)
    await query(`
      create table if not exists order_inventory_fulfillments (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        order_id bigint not null references orders(id) on delete cascade,
        product_id bigint not null references products(id) on delete restrict,
        inventory_movement_id bigint not null references inventory_movements(id) on delete restrict,
        quantity integer not null check (quantity > 0),
        created_at timestamptz not null default now(),
        unique (tenant_id, order_id)
      )
    `)
    await query(`create index if not exists order_inventory_fulfillments_product_idx on order_inventory_fulfillments (tenant_id, product_id, created_at desc)`)

    // Índices usados pela listagem paginada e pelos relatórios de vendas.
    // O tenant permanece como primeira chave para preservar a separação por empresa.
    await query(`create index if not exists orders_tenant_order_date_idx on orders (tenant_id, order_date desc)`)
    await query(`create index if not exists tracked_sales_tenant_sold_at_idx on tracked_sales (tenant_id, sold_at desc)`)
    await query(`create index if not exists platform_admin_audit_created_at_idx on platform_admin_audit_events (created_at desc)`)
    await query(`create index if not exists tenant_audit_requests_created_at_idx on tenant_audit_requests (created_at desc)`)
    await query(`create index if not exists tenant_audit_requests_kind_status_created_idx on tenant_audit_requests (request_kind, status, created_at desc)`)

    await query(
      `
        create table if not exists operational_audit_events (
          id bigserial primary key,
          tenant_id text not null references tenants(id) on delete cascade,
          action text not null,
          actor_type text not null default 'system',
          actor_id text not null default '',
          entity_type text not null default '',
          entity_id text not null default '',
          details jsonb not null default '{}'::jsonb,
          created_at timestamptz not null default now()
        )
      `
    )

    await query(`alter table agent_commands add column if not exists accepted_at timestamptz`)
    await query(`alter table agent_commands add column if not exists progress jsonb`)
    await query(`alter table agent_commands add column if not exists lease_expires_at timestamptz`)
    await query(`alter table agent_commands add column if not exists attempt integer not null default 0`)
    await query(`create index if not exists agent_commands_lease_idx on agent_commands (tenant_id, agent_id, status, lease_expires_at)`)
    await query(`alter table agents add column if not exists credential_version integer not null default 1`)
    await query(`alter table agents add column if not exists pending_secret_hash text`)
    await query(`alter table agents add column if not exists pending_credential_version integer`)
    await query(`alter table agents add column if not exists pending_secret_expires_at timestamptz`)
    await query(`alter table agents add column if not exists secret_rotated_at timestamptz`)
    await query(`alter table agents add column if not exists runtime_health jsonb`)

    // Production Job and slicing metrics are additive so existing jobs remain compatible.
    await query(`alter table print_jobs add column if not exists slicer_profile_id text`)
    await query(`alter table print_jobs add column if not exists slicer_profile_version text`)
    await query(`alter table print_jobs add column if not exists slicing_artifact_storage_key text`)
    await query(`alter table print_jobs add column if not exists slicing_artifact_name text`)
    await query(`alter table print_jobs add column if not exists slicing_artifact_format text`)
    await query(`alter table print_jobs add column if not exists slicing_artifact_sha256 text`)
    await query(`alter table print_jobs add column if not exists slicing_artifact_size_bytes bigint`)
    await query(`alter table print_jobs add column if not exists slicing_recorded_at timestamptz`)
    await query(`alter table print_jobs add column if not exists estimated_print_seconds numeric(12,2)`)
    await query(`alter table print_jobs add column if not exists estimated_filament_grams numeric(12,3)`)
    await query(`alter table print_jobs add column if not exists estimated_filament_millimeters numeric(14,3)`)
    await query(`alter table print_jobs add column if not exists actual_print_seconds numeric(12,2)`)
    await query(`alter table print_jobs add column if not exists actual_filament_grams numeric(12,3)`)
    await query(`alter table print_jobs add column if not exists actual_filament_millimeters numeric(14,3)`)
    await query(`alter table print_jobs add column if not exists metrics_source text`)
    await query(`alter table print_jobs add column if not exists metrics_recorded_at timestamptz`)
    await query(`alter table print_jobs add column if not exists actual_material_cost numeric(12,2)`)
    await query(`alter table print_jobs add column if not exists actual_energy_cost numeric(12,2)`)
    await query(`alter table print_jobs add column if not exists actual_maintenance_hours numeric(12,3)`)

    await query(`
      create table if not exists print_job_attempts (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        print_job_id bigint not null references print_jobs(id) on delete cascade,
        agent_command_id bigint references agent_commands(id) on delete set null,
        attempt_no integer not null,
        idempotency_key text not null,
        status text not null default 'pending',
        result jsonb not null default '{}'::jsonb,
        error_code text not null default '',
        claimed_at timestamptz,
        started_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (tenant_id, print_job_id, attempt_no),
        unique (tenant_id, idempotency_key)
      )
    `)
    await query(`create index if not exists print_job_attempts_lookup_idx on print_job_attempts (tenant_id, print_job_id, attempt_no desc)`)

    // Reservations keep material committed to a queued job visible without
    // changing the physical filament balance before printing is complete.
    await query(`
      create table if not exists print_job_material_reservations (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        print_job_id bigint not null references print_jobs(id) on delete cascade,
        filament_id bigint not null references filaments(id) on delete restrict,
        reserved_grams numeric(12,3) not null check (reserved_grams > 0),
        consumed_grams numeric(12,3),
        status text not null default 'active' check (status in ('active', 'pending', 'released', 'consumed')),
        last_error text not null default '',
        released_at timestamptz,
        consumed_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (tenant_id, print_job_id)
      )
    `)
    await query(`create index if not exists print_job_material_reservations_lookup_idx on print_job_material_reservations (tenant_id, status, filament_id, created_at)`)

    // A plan is the tenant-scoped source of truth that links an incoming sale
    // to ready-product reservations and, when needed, a production job.
    await query(`
      create table if not exists sales_fulfillment_plans (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        source_type text not null check (source_type in ('order', 'tracked_sale')),
        source_id bigint not null,
        product_id bigint not null references products(id) on delete restrict,
        requested_quantity integer not null check (requested_quantity > 0),
        reserved_quantity integer not null default 0 check (reserved_quantity >= 0),
        production_quantity integer not null default 0 check (production_quantity >= 0),
        status text not null default 'reserved' check (status in ('reserved', 'partial_production', 'awaiting_material', 'cancelled', 'fulfilled')),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (tenant_id, source_type, source_id)
      )
    `)
    await query(`create index if not exists sales_fulfillment_plans_lookup_idx on sales_fulfillment_plans (tenant_id, status, product_id, created_at desc)`)
    await query(`alter table print_jobs add column if not exists fulfillment_plan_id bigint references sales_fulfillment_plans(id) on delete set null`)
    await query(`alter table print_jobs add column if not exists retry_of_job_id bigint references print_jobs(id) on delete set null`)
    await query(`create index if not exists print_jobs_retry_lookup_idx on print_jobs (tenant_id, retry_of_job_id, created_at desc)`)
    await query(`drop index if exists print_jobs_tracked_sale_unique_idx`)
    await query(`create index if not exists print_jobs_tracked_sale_idx on print_jobs (tenant_id, tracked_sale_id) where tracked_sale_id is not null`)
    await query(`
      create table if not exists production_outputs (
        id bigserial primary key,
        tenant_id text not null references tenants(id) on delete cascade,
        print_job_id bigint not null references print_jobs(id) on delete cascade,
        expected_quantity integer not null check (expected_quantity > 0),
        approved_quantity integer not null default 0 check (approved_quantity >= 0),
        rejected_quantity integer not null default 0 check (rejected_quantity >= 0),
        status text not null default 'pending_quality' check (status in ('pending_quality', 'approved')),
        created_at timestamptz not null default now(),
        approved_at timestamptz,
        updated_at timestamptz not null default now(),
        unique (tenant_id, print_job_id),
        check (approved_quantity + rejected_quantity <= expected_quantity)
      )
    `)

    await query(
      `
        create table if not exists agent_event_receipts (
          tenant_id text not null references tenants(id) on delete cascade,
          agent_id text not null,
          event_id text not null,
          event_type text not null,
          received_at timestamptz not null default now(),
          primary key (tenant_id, agent_id, event_id)
        )
      `
    )

    await query(
      `
        create index if not exists agent_event_receipts_received_idx
        on agent_event_receipts (tenant_id, received_at desc)
      `
    )

    // ==================================================
    // ÍNDICES + RLS DAS TABELAS DE TENANT
    // ==================================================

    // Autoria individual para a isencao comercial de desenvolvimento do Agent.
    // NULL preserva o comportamento dos codigos/comandos legados, sem inferir autor.
    await query(`alter table agent_pairing_codes add column if not exists issuer_user_id text`)
    await query(`alter table agent_commands add column if not exists requested_by_user_id text`)

    for (
      const table
      of tenantTables
    ) {
      await query(
        `
          create index if not exists
            ${table}_tenant_id_idx

          on ${table} (
            tenant_id
          )
        `
      )

      await enableTenantIsolation(
        table
      )
    }
  }
