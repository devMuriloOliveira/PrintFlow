import { withTenant } from '../db/pool.js'
import { activeAgentDeveloperSql, agentDeveloperEmailHashes } from './agentDeveloperAccess.js'

export const claimAgentPairingCode = async (pairing, companyAccess, runWithTenant = withTenant) => {
  const result = await runWithTenant(pairing.tenant_id, client => client.query(
    `update agent_pairing_codes
        set used_at = now()
      where id = $1
        and tenant_id = $2
        and used_at is null
        and expires_at > now()
        and ($3::boolean or ${activeAgentDeveloperSql('agent_pairing_codes.issuer_user_id', 'agent_pairing_codes.tenant_id', '$4')})
      returning id`,
    [pairing.id, pairing.tenant_id, companyAccess, agentDeveloperEmailHashes()]
  ))
  return Boolean(result.rows[0])
}
