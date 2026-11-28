import { env } from '../config/env.js'
import { blindIndexesForLookup, decryptField } from '../security/crypto.js'
import { withTenant } from '../db/pool.js'

export const agentDeveloperEmailHashes = () => env.platformSuperAdminEmails.flatMap(email => blindIndexesForLookup(email))

// Every command uses the persisted server-side author. The membership roles are
// the roles currently allowed production.manage by auth/authorization.js.
export const activeAgentDeveloperSql = (actor, tenant, hashes) => `exists (
  select 1 from users developer
  join tenant_memberships membership on membership.user_id = developer.id
    and membership.tenant_id = ${tenant} and membership.status = 'active'
    and membership.role in ('owner', 'admin', 'producao')
  join platform_super_admins administrator on administrator.user_id = developer.id
    and administrator.status = 'active'
  where developer.id::text = ${actor} and developer.tenant_id = ${tenant}
    and developer.status = 'active' and developer.role = 'platform_super_admin'
    and developer.email_hash = any(${hashes}::text[])
)`

export const findAgentDeveloper = async (executeQuery, tenantId, userId) => {
  if (!userId) return null
  const result = await executeQuery(`
    select account.id, account.email from users account
    where account.id::text = $1 and account.tenant_id = $2
      and ${activeAgentDeveloperSql('account.id::text', 'account.tenant_id', '$3')}
    limit 1
  `, [String(userId), tenantId, agentDeveloperEmailHashes()])
  const row = result.rows[0]
  return row ? { id: String(row.id), tenantId, email: decryptField(row.email), platformRole: 'platform_super_admin' } : null
}

export const selectPendingAgentCommand = (agent, companyAccess, runWithTenant = withTenant) => runWithTenant(agent.tenant_id, client => client.query(`
  select id, command, payload, status, created_at
    from agent_commands
   where agent_id = $1 and tenant_id = $2 and status = 'pending'
     and ($3::boolean or ${activeAgentDeveloperSql('agent_commands.requested_by_user_id', 'agent_commands.tenant_id', '$4')})
   order by created_at asc, id asc limit 1
`, [agent.id, agent.tenant_id, companyAccess, agentDeveloperEmailHashes()]))

export const claimPendingAgentCommand = (agent, commandId, payload, companyAccess, runWithTenant = withTenant) => runWithTenant(agent.tenant_id, client => client.query(`
  update agent_commands set status = 'running', started_at = now(),
    accepted_at = coalesce(accepted_at, now()), lease_expires_at = now() + interval '3 minutes',
    attempt = coalesce(attempt, 0) + 1, payload = $2::jsonb
  where id = $1 and agent_id = $3 and tenant_id = $4 and status = 'pending'
    and ($5::boolean or ${activeAgentDeveloperSql('agent_commands.requested_by_user_id', 'agent_commands.tenant_id', '$6')})
  returning id
`, [commandId, JSON.stringify(payload), agent.id, agent.tenant_id, companyAccess, agentDeveloperEmailHashes()]))
