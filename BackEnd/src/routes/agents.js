import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  query,
  tenantQuery,
  withTenant
} from '../db/pool.js'

import {
  readJsonBody
} from '../http/body.js'

import {
  sendJson
} from '../http/response.js'

import {
  getAuthUser
} from './auth.js'

import {
  createPrintCompatibilityTarget,
  resolvePrintProfileForSlicing,
  validatePrintCompatibility
} from '../services/printValidation.js'

import {
  openPrintFileReadStream,
  savePrintFileStream
} from '../services/printFileStorage.js'

import {
  isAgentPrinterControlAction,
  isAgentPrinterActionSupported
} from '../services/agentPrinterCapabilities.js'

import {
  writeAuditEvent,
  writeOperationalNotification
} from '../services/operationalEvents.js'

import {
  assertTenantResourceLimit,
  resolveTenantEntitlement,
  supportsSubscriptionFeature
} from '../services/subscriptionEntitlements.js'

import {
  publishAgentCommandAvailable,
  subscribeAgentEvents
} from '../services/agentRealtime.js'

import { normalizeAgentMetrics, recordProductionJobMetrics } from '../services/productionJobMetrics.js'
import { recordProductionJobSlicingArtifact, resolvePrintProfileForSlicedArtifact } from '../services/productionJobSlicing.js'
import { ensureFulfillmentPrintJobMaterial } from '../services/productionInventory.js'
import { syncAgentPrinterHeartbeat } from '../services/agentPrinterHeartbeat.js'
import { normalizeAgentRuntimeHealth } from '../services/agentRuntimeHealth.js'
import { normalizeAgentCommandProgress } from '../services/agentCommandProgress.js'
import {
  isAgentVersionSupported,
  unsupportedAgentVersionPayload
} from '../services/agentVersionPolicy.js'
import { claimAgentPairingCode } from '../services/agentPairingCode.js'
import { findAgentDeveloper, selectPendingAgentCommand, claimPendingAgentCommand } from '../services/agentDeveloperAccess.js'
import {
  decryptPrinterConnectionOptions,
  encryptPrinterConnectionOptions,
  redactCommandSecrets,
  stripPrinterConnectionSecrets,
  validatePrinterConnectionRequest
} from '../services/agentPrinterConnectionSecurity.js'

// ======================================================
// CONFIGURAÃ‡Ã•ES
// ======================================================

// Evita caracteres fÃ¡ceis de confundir,
// como 0/O e 1/I.
const alphabet =
  'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

// ======================================================
// CÃ“DIGO DE PAREAMENTO
// ======================================================

const randomPart = (
  length = 4
) => {
  let value = ''

  for (
    let i = 0;
    i < length;
    i += 1
  ) {
    const index =
      crypto.randomInt(
        0,
        alphabet.length
      )

    value +=
      alphabet[index]
  }

  return value
}

const createPairingCode =
  () => {
    return `PF-${randomPart()}-${randomPart()}`
  }

const hashPairingCode = (
  code
) => {
  return crypto
    .createHash(
      'sha256'
    )
    .update(
      code
    )
    .digest(
      'hex'
    )
}

// ======================================================
// PROTEÃ‡ÃƒO DE SEGREDOS DOS COMANDOS
// ======================================================
//
// DATA_ENCRYPTION_KEY fica somente no BackEnd.
//
// O LAN Access Code da Bambu:
//
// FrontEnd
//   â†“
// BackEnd recebe em texto
//   â†“
// AES-256-GCM
//   â†“
// banco recebe somente ciphertext
//   â†“
// Agent autenticado busca comando
//   â†“
// BackEnd descriptografa em memÃ³ria
//   â†“
// Agent recebe accessCode
//
// O Agent nunca recebe DATA_ENCRYPTION_KEY.
// ======================================================

export const authenticateAgentRequest =
  async (
    req
  ) => {
    const agentId =
      String(
        req.headers[
          'x-agent-id'
        ] ||
        ''
      ).trim()

    const agentSecret =
      String(
        req.headers[
          'x-agent-secret'
        ] ||
        ''
      ).trim()

    if (
      !agentId ||
      !agentSecret
    ) {
      return null
    }

    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    const result =
      await query(
        `
          select
            id,
            tenant_id,
            agent_version
          from agents
          where id = $1
            and (
              secret_hash = $2
              or (
                pending_secret_hash = $2
                and pending_secret_expires_at > now()
              )
            )
            and secret_hash is not null
            and status <> 'revoked'
          limit 1
        `,
        [
          agentId,
          secretHash
        ]
      )

    const agent = result.rows[0] || null
    return agent && isAgentVersionSupported(agent.agent_version)
      ? agent
      : null
  }

// ======================================================
// DESCRIPTOGRAFAR SEGREDO
// ======================================================

export const handleAgentPairingCodeCreate =
  async (
    req,
    res
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    const code =
      createPairingCode()

    const codeHash =
      hashPairingCode(
        code
      )

    // CÃ³digo vÃ¡lido por 10 minutos.
    const expiresAt =
      new Date(
        Date.now() +
        10 *
        60 *
        1000
      )

    await tenantQuery(
      user.tenantId,
      `
        insert into agent_pairing_codes (
          tenant_id,
          code_hash,
          expires_at,
          issuer_user_id
        )
        values (
          $1,
          $2,
          $3,
          $4
        )
      `,
      [
        user.tenantId,
        codeHash,
        expiresAt,
        String(user.id)
      ]
    )

    return sendJson(
      res,
      201,
      {
        code,

        expiresAt:
          expiresAt
            .toISOString()
      }
    )
  }

// ======================================================
// PAREAR AGENT
// ======================================================

export const handleAgentPair =
  async (
    req,
    res
  ) => {
    const body =
      await readJsonBody(
        req
      )

    const code =
      String(
        body.code || ''
      )
        .trim()
        .toUpperCase()

    const machineName =
      String(
        body.machineName ||
        ''
      ).trim()

    const platform =
      String(
        body.platform ||
        ''
      ).trim()

    const architecture =
      String(
        body.architecture ||
        ''
      ).trim()

    const version =
      String(
        body.version ||
        ''
      ).trim()

    if (!isAgentVersionSupported(version)) {
      return sendJson(
        res,
        426,
        unsupportedAgentVersionPayload()
      )
    }

    if (!code) {
      return sendJson(
        res,
        400,
        {
          error:
            'Codigo de conexao obrigatorio'
        }
      )
    }

    if (!machineName) {
      return sendJson(
        res,
        400,
        {
          error:
            'Nome do computador obrigatorio'
        }
      )
    }

    const codeHash =
      hashPairingCode(
        code
      )

    /*
     * Aqui ainda nÃ£o sabemos
     * o tenant do Agent.
     */
    const pairingResult =
      await query(
        `
          select
            id,
            tenant_id,
            expires_at,
            used_at,
            issuer_user_id
          from agent_pairing_codes
          where code_hash = $1
          limit 1
        `,
        [
          codeHash
        ]
      )

    const pairing =
      pairingResult
        .rows[0]

    if (!pairing) {
      return sendJson(
        res,
        400,
        {
          error:
            'Codigo de conexao invalido'
        }
      )
    }

    if (
      pairing.used_at
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Este codigo ja foi utilizado'
        }
      )
    }

    if (
      new Date(
        pairing.expires_at
      ).getTime() <
      Date.now()
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Codigo de conexao expirado'
        }
      )
    }

    const developer = await withTenant(pairing.tenant_id, client => findAgentDeveloper(client.query.bind(client), pairing.tenant_id, pairing.issuer_user_id))
    const companyEntitlement = await resolveTenantEntitlement(pairing.tenant_id)
    const companyAccess = supportsSubscriptionFeature(companyEntitlement, 'agent')
    if (!companyAccess && !developer) {
      return sendJson(res, 403, { error: 'O Fila Agent esta disponivel apenas no plano PRO.' })
    }

    // ==================================================
    // CRIAR SECRET DO AGENT
    // ==================================================

    await withTenant(
      pairing.tenant_id,
      client =>
        assertTenantResourceLimit(
          client,
          pairing.tenant_id,
          'agents',
          { actor: developer }
        )
    )

    // A transicao unused -> used precisa ser atomica. A leitura anterior e
    // apenas informativa; a confirmacao tambem revalida o emissor quando o
    // plano da empresa nao inclui Agent.
    const pairingClaimed = await claimAgentPairingCode(pairing, companyAccess)

    if (!pairingClaimed) {
      return sendJson(res, 409, {
        error: 'Este codigo ja foi utilizado ou expirou'
      })
    }

    const agentSecret =
      `pf_agent_${crypto
        .randomBytes(32)
        .toString('hex')}`

    /*
     * Nunca salvamos agentSecret
     * puro no banco.
     */
    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    const agentResult =
      await query(
        `
          insert into agents (
            tenant_id,
            name,
            machine_name,
            platform,
            architecture,
            agent_version,
            secret_hash,
            secret_rotated_at,
            status,
            last_seen_at
          )
          values (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            now(),
            'online',
            now()
          )

          on conflict (
            tenant_id,
            machine_name
          )

          do update set
            platform =
              excluded.platform,

            architecture =
              excluded.architecture,

            agent_version =
              excluded.agent_version,

            secret_hash =
              excluded.secret_hash,

            secret_rotated_at =
              now(),

            runtime_health =
              agents.runtime_health #- '{capabilities,reconcilePrintStart}',

            pending_secret_hash =
              null,

            pending_credential_version =
              null,

            pending_secret_expires_at =
              null,

            status =
              'online',

            last_seen_at =
              now(),

            updated_at =
              now()

          returning
            id,
            tenant_id,
            machine_name,
            (
              select name
              from tenants
              where id = $1
              limit 1
            ) as tenant_name
        `,
        [
          pairing.tenant_id,
          machineName,
          machineName,
          platform,
          architecture,
          version,
          secretHash
        ]
      )

    /*
     * CÃ³digo de pareamento Ã©
     * utilizado somente uma vez.
     */
    const agent =
      agentResult
        .rows[0]

    return sendJson(
      res,
      201,
      {
        agentId:
          String(
            agent.id
          ),

        agentSecret,

        tenantId:
          agent.tenant_id,

        tenantName:
          agent.tenant_name ||
          '',

        machineName:
          agent.machine_name
      }
    )
  }

// ======================================================
// VERIFICAR AGENT
// ======================================================

export const handleAgentVerify =
  async (
    req,
    res
  ) => {
    const agentId =
      String(
        req.headers[
          'x-agent-id'
        ] ||
        ''
      ).trim()

    const agentSecret =
      String(
        req.headers[
          'x-agent-secret'
        ] ||
        ''
      ).trim()

    if (
      !agentId ||
      !agentSecret
    ) {
      return sendJson(
        res,
        401,
        {
          error:
            'Credenciais do Agent obrigatorias'
        }
      )
    }


    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    const result =
      await query(
        `
          select
            id,
            tenant_id,
            machine_name,
            platform,
            architecture,
            agent_version,
            status
          from agents
          where id = $1
            and (
              secret_hash = $2
              or (
                pending_secret_hash = $2
                and pending_secret_expires_at > now()
              )
            )
            and secret_hash is not null
            and status <> 'revoked'
          limit 1
        `,
        [
          agentId,
          secretHash
        ]
      )

    const agent =
      result.rows[0]

    if (agent && !isAgentVersionSupported(agent.agent_version)) {
      return sendJson(
        res,
        426,
        unsupportedAgentVersionPayload()
      )
    }

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    await query(
      `
        update agents
        set
          status =
            'online',


          last_seen_at =
            now(),

          updated_at =
            now()

        where id = $1
      `,
      [
        agent.id
      ]
    )

    return sendJson(
      res,
      200,
      {
        status:
          'authenticated',

        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name,

          platform:
            agent.platform,

          architecture:
            agent.architecture,

          version:
            agent.agent_version
        }
      }
    )
  }

// ======================================================
// HEARTBEAT
// ======================================================

export const handleAgentHeartbeat =
  async (
    req,
    res
  ) => {
    const agentId =
      String(
        req.headers[
          'x-agent-id'
        ] ||
        ''
      ).trim()

    const agentSecret =
      String(
        req.headers[
          'x-agent-secret'
        ] ||
        ''
      ).trim()

    if (
      !agentId ||
      !agentSecret
    ) {
      return sendJson(
        res,
        401,
        {
          error:
            'Credenciais do Agent obrigatorias'
        }
      )
    }

    const body =
      await readJsonBody(
        req
      )

    const version =
      String(
        body.version ||
        ''
      ).trim()

    if (!isAgentVersionSupported(version)) {
      return sendJson(
        res,
        426,
        unsupportedAgentVersionPayload()
      )
    }

    const platform =
      String(
        body.platform ||
        ''
      ).trim()

    const architecture =
      String(
        body.architecture ||
        ''
      ).trim()

    const runtimeHealth = normalizeAgentRuntimeHealth(body.runtimeHealth)

    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    const result =
      await query(
        `
          update agents
          set
            status =
              'online',


            agent_version =
              case
                when $3 <> '' then $3
                else agent_version
              end,

            platform =
              case
                when $4 <> '' then $4
                else platform
              end,

            architecture =
              case
                when $5 <> '' then $5
                else architecture
              end,
            runtime_health =
              coalesce($6::jsonb || jsonb_build_object('recordedAtMs', floor(extract(epoch from clock_timestamp()) * 1000)::bigint),
                runtime_health #- '{capabilities,reconcilePrintStart}'),
            last_seen_at =
              now(),

            updated_at =
              now()

          where id = $1
            and (
              secret_hash = $2
              or (
                pending_secret_hash = $2
                and pending_secret_expires_at > now()
              )
            )
            and secret_hash is not null
            and status <> 'revoked'

          returning
            id,
            tenant_id,
            machine_name,
            last_seen_at
        `,
        [
          agentId,
          secretHash,
          version,
          platform,
          architecture,
          runtimeHealth ? JSON.stringify(runtimeHealth) : null
        ]
      )

    const agent =
      result.rows[0]

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    if (Array.isArray(body.printers)) {
      await withTenant(
        agent.tenant_id,
        client => syncAgentPrinterHeartbeat({
          client,
          tenantId: agent.tenant_id,
          agentId: agent.id,
          printers: body.printers
        })
      )
    }

    return sendJson(
      res,
      200,
      {
        status:
          'online',

        lastSeenAt:
          agent.last_seen_at
      }
    )
  }

// ======================================================
// LISTAR IMPRESSORAS PARA RESTAURACAO APOS REINICIO
// ======================================================

export const handleAgentPrinterReconnectList = async (req, res) => {
  const agent = await authenticateAgentRequest(req)

  if (!agent) {
    return sendJson(res, 401, { error: 'Agent invalido' })
  }

  const result = await tenantQuery(
    agent.tenant_id,
    `
      select
        id,
        protocol,
        connection_type,
        name,
        manufacturer,
        model,
        serial,
        ip,
        port,
        metadata
      from agent_printers
      where tenant_id = $1
        and agent_id = $2
        and status <> 'disconnected'
      order by created_at asc
    `,
    [agent.tenant_id, agent.id]
  )

  const printers = result.rows.map(storedPrinter => {
    const metadata = storedPrinter.metadata && typeof storedPrinter.metadata === 'object'
      ? storedPrinter.metadata
      : {}

    const printer = {
      id: String(storedPrinter.id),
      protocol: storedPrinter.protocol,
      connectionType: storedPrinter.connection_type,
      name: storedPrinter.name,
      manufacturer: storedPrinter.manufacturer,
      model: storedPrinter.model,
      serial: storedPrinter.serial,
      ip: storedPrinter.ip,
      port: storedPrinter.port ? Number(storedPrinter.port) : undefined
    }

    for (const field of ['software', 'baudRate', 'firmware']) {
      if (metadata[field] !== undefined && metadata[field] !== null) {
        printer[field] = field === 'baudRate' ? Number(metadata[field]) : metadata[field]
      }
    }

    if (metadata.mock === true) printer.mock = true

    return printer
  })

  return sendJson(res, 200, { printers })
}

export const handleAgentCredentialRotate = async (req, res) => {
  const agent = await authenticateAgentRequest(req)
  if (!agent) return sendJson(res, 401, { error: 'Agent invalido' })

  const currentSecretHash = crypto.createHash('sha256').update(String(req.headers['x-agent-secret'] || '')).digest('hex')
  const newSecret = crypto.randomBytes(32).toString('base64url')
  const newSecretHash = crypto.createHash('sha256').update(newSecret).digest('hex')
  const result = await query(
    `update agents
     set pending_secret_hash = $3,
         pending_credential_version = coalesce(credential_version, 1) + 1,
         pending_secret_expires_at = now() + interval '15 minutes',
         updated_at = now()
     where id = $1 and tenant_id = $2 and secret_hash = $4
       and (pending_secret_hash is null or pending_secret_expires_at <= now())
       and coalesce(secret_rotated_at, created_at) <= now() - interval '30 days'
     returning pending_credential_version`,
    [agent.id, agent.tenant_id, newSecretHash, currentSecretHash]
  )
  if (!result.rowCount) return sendJson(res, 200, { rotated: false })
  return sendJson(res, 200, { agentSecret: newSecret, credentialVersion: result.rows[0].pending_credential_version })
}

export const handleAgentCredentialRotateConfirm = async (req, res) => {
  const agent = await authenticateAgentRequest(req)
  if (!agent) return sendJson(res, 401, { error: 'Agent invalido' })
  const secretHash = crypto.createHash('sha256').update(String(req.headers['x-agent-secret'] || '')).digest('hex')
  const result = await query(
    `update agents
     set secret_hash = pending_secret_hash,
         credential_version = pending_credential_version,
         pending_secret_hash = null,
         pending_credential_version = null,
         pending_secret_expires_at = null,
         secret_rotated_at = now(),
         runtime_health = runtime_health #- '{capabilities,reconcilePrintStart}',
         updated_at = now()
     where id = $1 and tenant_id = $2 and pending_secret_hash = $3
       and pending_secret_expires_at > now()
     returning credential_version`,
    [agent.id, agent.tenant_id, secretHash]
  )
  if (result.rowCount) return sendJson(res, 200, { credentialVersion: result.rows[0].credential_version })
  const current = await query(
    `select credential_version from agents where id = $1 and tenant_id = $2 and secret_hash = $3 limit 1`,
    [agent.id, agent.tenant_id, secretHash]
  )
  if (current.rowCount) return sendJson(res, 200, { credentialVersion: current.rows[0].credential_version })
  return sendJson(res, 409, { error: 'Nenhuma rotacao pendente para confirmar.' })
}

export const handleAgentEvents =
  async (
    req,
    res
  ) => {
    const agent =
      await authenticateAgentRequest(
        req
      )

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    subscribeAgentEvents(
      agent,
      req,
      res
    )
  }

export const handleAgentEventSync =
  async (
    req,
    res
  ) => {
    const agent =
      await authenticateAgentRequest(
        req
      )

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    const body =
      await readJsonBody(
        req
      )
    const events =
      Array.isArray(body?.events)
        ? body.events.slice(0, 50)
        : []

    if (
      !Array.isArray(body?.events) ||
      body.events.length > 50
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Lote de eventos invalido.'
        }
      )
    }

    let accepted =
      0

    await withTenant(
      agent.tenant_id,
      async client => {
        for (const event of events) {
          const localEventId =
            String(
              event?.id ||
              ''
            ).trim()
          const eventType =
            String(
              event?.type ||
              ''
            ).trim().toLowerCase()

          if (
            !localEventId ||
            !/^[a-z0-9._:-]{1,100}$/i.test(localEventId) ||
            !/^[a-z0-9._:-]{1,80}$/i.test(eventType)
          ) {
            continue
          }

          const receipt =
            await client.query(
              `
                insert into agent_event_receipts (
                  tenant_id,
                  agent_id,
                  event_id,
                  event_type
                ) values ($1, $2, $3, $4)
                on conflict (
                  tenant_id,
                  agent_id,
                  event_id
                ) do nothing
                returning event_id
              `,
              [
                agent.tenant_id,
                String(agent.id),
                localEventId,
                eventType
              ]
            )

          if (!receipt.rows[0]) {
            continue
          }

          const payload =
            event?.payload &&
            typeof event.payload === 'object'
              ? event.payload
              : {}
          const details = {
            localEventId,
            commandId:
              String(payload.commandId || '').slice(0, 120),
            commandType:
              String(payload.commandType || '').slice(0, 80),
            success:
              payload.success !== false,
            status:
              String(payload.status || '').slice(0, 80) || null,
            queuedAt:
              String(event.createdAt || '').slice(0, 40)
          }

          await writeAuditEvent(
            agent.tenant_id,
            {
              action:
                `agent.sync.${eventType}`,
              actorType:
                'agent',
              actorId:
                String(agent.id),
              entityType:
                details.commandId
                  ? 'agent_command'
                  : 'agent',
              entityId:
                details.commandId ||
                String(agent.id),
              details
            },
            client
          )
          accepted += 1
        }
      }
    )

    return sendJson(
      res,
      200,
      {
        accepted
      }
    )
  }

export const handleAgentPrintJobMetrics = async (req, res, printJobId) => {
  const agent = await authenticateAgentRequest(req)
  if (!agent) return sendJson(res, 401, { error: 'Agent invalido' })

  let payload
  try {
    payload = await readJsonBody(req)
    normalizeAgentMetrics(payload)
  } catch (error) {
    return sendJson(res, 400, { error: error.message || 'Metricas invalidas.' })
  }
  let result
  try {
    result = await withTenant(agent.tenant_id, (client) => recordProductionJobMetrics({
      client,
      tenantId: agent.tenant_id,
      agentId: agent.id,
      printJobId,
      payload
    }))
  } catch (error) {
    if (error?.statusCode === 409) return sendJson(res, 409, { error: error.message })
    throw error
  }

  if (!result) return sendJson(res, 404, { error: 'Production Job nao encontrado para este Agent.' })
  return sendJson(res, 200, result)
}

export const readAgentSlicingHeader = (headers, field) => {
  const current = String(headers[`x-agent-${field}`] ?? '').trim()
  return current || String(headers[`x-printflow-${field}`] ?? '').trim()
}

export const handleAgentPrintJobSlicingArtifact = async (req, res, printJobId) => {
  const agent = await authenticateAgentRequest(req)
  if (!agent) return sendJson(res, 401, { error: 'Agent invalido' })

  const fileName = readAgentSlicingHeader(req.headers, 'file-name')
  const format = readAgentSlicingHeader(req.headers, 'file-format').toLowerCase()
  const profileId = readAgentSlicingHeader(req.headers, 'slicer-profile-id')
  const profileVersion = readAgentSlicingHeader(req.headers, 'slicer-profile-version')
  const idempotencyKey = readAgentSlicingHeader(req.headers, 'idempotency-key')
  if (!fileName || format !== 'gcode' || !profileId || !profileVersion || !idempotencyKey) {
    return sendJson(res, 400, { error: 'Metadados do artefato de slicing invalidos.' })
  }

  const job = await tenantQuery(agent.tenant_id,
    `select j.id
       from print_jobs j
       join agent_printers ap on ap.id = j.agent_printer_id and ap.tenant_id = j.tenant_id
      where j.tenant_id = $1 and j.id = $2 and ap.agent_id = $3 and j.status in ('queued', 'awaiting_confirmation')
      limit 1`,
    [agent.tenant_id, printJobId, agent.id]
  )
  if (!job.rowCount) return sendJson(res, 404, { error: 'Production Job nao encontrado para este Agent.' })

  let stored
  try {
    stored = await savePrintFileStream({
      tenantId: agent.tenant_id,
      productId: `job-${printJobId}`,
      fileName,
      format,
      stream: req
    })
  } catch (error) {
    return sendJson(res, 400, { error: error.message || 'Nao foi possivel armazenar o artefato.' })
  }

  try {
    const result = await withTenant(agent.tenant_id, (client) => recordProductionJobSlicingArtifact({
      client,
      tenantId: agent.tenant_id,
      agentId: agent.id,
      printJobId,
      payload: {
        idempotencyKey,
        profileId,
        profileVersion,
        estimatedPrintSeconds: readAgentSlicingHeader(req.headers, 'estimated-print-seconds'),
        estimatedFilamentGrams: readAgentSlicingHeader(req.headers, 'estimated-filament-grams'),
        estimatedFilamentMillimeters: readAgentSlicingHeader(req.headers, 'estimated-filament-millimeters'),
        artifact: {
          ...stored,
          name: stored.fileName
        }
      }
    }))
    if (!result) return sendJson(res, 404, { error: 'Production Job nao encontrado para este Agent.' })
    return sendJson(res, 200, result)
  } catch (error) {
    if (error?.statusCode === 409) return sendJson(res, 409, { error: error.message })
    throw error
  }
}

// ======================================================
// LISTAR AGENTS
// ======================================================

export const handleAgentsList =
  async (
    req,
    res
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    const result =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            name,
            machine_name,
            platform,
            architecture,
            agent_version,
            status,
            last_seen_at,
            created_at,
            updated_at
          from agents
          where tenant_id = $1
            and status <> 'revoked'
          order by
            created_at desc
        `,
        [
          user.tenantId
        ]
      )

    const agents =
      result.rows.map(
        agent => ({
          id:
            String(
              agent.id
            ),

          name:
            agent.name,

          machineName:
            agent.machine_name,

          platform:
            agent.platform,

          architecture:
            agent.architecture,

          version:
            agent.agent_version,

          status:
            agent.status,

          lastSeenAt:
            agent.last_seen_at,

          createdAt:
            agent.created_at,

          updatedAt:
            agent.updated_at
        })
      )

    return sendJson(
      res,
      200,
      {
        agents
      }
    )
  }

// ======================================================
// REVOGAR AGENT
// ======================================================

export const handleAgentRevoke =
  async (
    req,
    res,
    agentId
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    const result =
      await tenantQuery(
        user.tenantId,
        `
          update agents
          set
            status = 'revoked',
            secret_hash = null,
            pending_secret_hash = null,
            pending_credential_version = null,
            pending_secret_expires_at = null,
            updated_at = now()
          where tenant_id = $1
            and id = $2
          returning
            id
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    if (!result.rows[0]) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    await tenantQuery(
      user.tenantId,
      `
        update agent_commands
        set
          status = 'failed',
          result = $3::jsonb,
          payload = case
            when command = 'connect_printer'
              then jsonb_set(coalesce(payload, '{}'::jsonb), '{options}', '{}'::jsonb, true)
            else payload
          end,
          completed_at = now(),
          lease_expires_at = null
        where tenant_id = $1
          and agent_id = $2
          and status in ('pending', 'running')
      `,
      [
        user.tenantId,
        agentId,
        JSON.stringify({
          success:
            false,
          error:
            'Agent revogado pelo usuario.'
        })
      ]
    )

    return sendJson(
      res,
      200,
      {
        status:
          'revoked'
      }
    )
  }

// ======================================================
// CRIAR COMANDO DE DESCOBERTA
// ======================================================

export const handleAgentDiscoverCreate =
  async (
    req,
    res,
    agentId
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    /*
     * Confirma que o Agent
     * pertence ao tenant.
     */
    const agentResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            machine_name
          from agents
          where tenant_id = $1
            and id = $2
          limit 1
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    const commandResult =
      await tenantQuery(
        user.tenantId,
        `
          insert into agent_commands (
            tenant_id,
            agent_id,
            command,
            payload,
            status,
            requested_by_user_id
          )
          values (
            $1,
            $2,
            'discover_printers',
            '{}'::jsonb,
            'pending',
            $3
          )

          returning
            id,
            command,
            status,
            created_at
        `,
        [
          user.tenantId,
          agent.id,
          String(user.id)
        ]
      )

    const command =
      commandResult
        .rows[0]

    publishAgentCommandAvailable({
      agentId:
        agent.id
    })

    return sendJson(
      res,
      201,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          status:
            command.status,

          createdAt:
            command.created_at
        },

        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name
        }
      }
    )
  }

// ======================================================
// BUSCAR PRÃ“XIMO COMANDO DO AGENT
// ======================================================

export const handleAgentCommandsPending =
  async (
    req,
    res
  ) => {
    const agentId =
      String(
        req.headers[
          'x-agent-id'
        ] ||
        ''
      ).trim()

    const agentSecret =
      String(
        req.headers[
          'x-agent-secret'
        ] ||
        ''
      ).trim()

    if (
      !agentId ||
      !agentSecret
    ) {
      return sendJson(
        res,
        401,
        {
          error:
            'Credenciais do Agent obrigatorias'
        }
      )
    }

    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    // ==================================================
    // AUTENTICAR AGENT
    // ==================================================

    const agentResult =
      await query(
        `
          select
            id,
            tenant_id
          from agents
          where id = $1
            and (
              secret_hash = $2
              or (
                pending_secret_hash = $2
                and pending_secret_expires_at > now()
              )
            )
            and secret_hash is not null
            and status <> 'revoked'
          limit 1
        `,
        [
          agentId,
          secretHash
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    // A isencao individual e validada por autor na selecao e na reivindicacao.
    // Codigos/comandos legados sem autor continuam sujeitos ao plano da empresa.
    const entitlement = await resolveTenantEntitlement(agent.tenant_id)
    const companyAgentAccess = supportsSubscriptionFeature(entitlement, 'agent')

    // ==================================================
    // EXPIRAR COMANDOS TRAVADOS
    // ==================================================
    //
    // Se o Agent cair depois de buscar um comando,
    // ele ficava indefinidamente como running.
    // ==================================================

    const claimResult =
      await query(
      `
        update agent_commands
        set
          status = 'failed',
          result = case when command = 'start_print' then $3::jsonb || jsonb_build_object(
            'code', 'PRINT_START_UNCONFIRMED',
            'result', jsonb_build_object('startConfirmation', 'unconfirmed')
          ) when command = 'reconcile_print_start' then $3::jsonb || jsonb_build_object(
            'code', 'RECONCILIATION_LEASE_EXPIRED', 'reconciliationCommandId', id::text
          ) else $3::jsonb end,
          payload = case
            when command = 'connect_printer'
              then jsonb_set(coalesce(payload, '{}'::jsonb), '{options}', '{}'::jsonb, true)
            else payload
          end,
          completed_at = now(),
          lease_expires_at = null
        where agent_id = $1
          and tenant_id = $2
          and status = 'running'
          and coalesce(lease_expires_at, started_at + interval '3 minutes') < now()
      `,
      [
        agent.id,
        agent.tenant_id,
        JSON.stringify({
          success:
            false,

          error:
            'O Agent nao concluiu o comando dentro do tempo esperado.'
        })
      ]
    )

    // ==================================================
    // BUSCAR COMANDO
    // ==================================================

    const commandResult =
      await selectPendingAgentCommand(agent, companyAgentAccess)

    const command =
      commandResult
        .rows[0]

    if (!command) {
      return sendJson(
        res,
        200,
        {
          command:
            null
        }
      )
    }

    // ==================================================
    // PREPARAR PAYLOAD
    // ==================================================

    let payloadForAgent =
      command.payload ||
      {}

    let payloadForStorage =
      command.payload ||
      {}

    if (command.command === 'connect_printer') {
      const protocol = payloadForAgent?.printer?.protocol
      const prepared = decryptPrinterConnectionOptions({
        tenantId: agent.tenant_id,
        agentId: agent.id,
        protocol,
        options: payloadForAgent?.options || {}
      })
      payloadForAgent = structuredClone(payloadForAgent)
      payloadForAgent.options = prepared.optionsForAgent
      payloadForStorage = structuredClone(payloadForStorage)
      payloadForStorage.options = prepared.optionsForStorage
    }
    // MARCAR COMO RUNNING
    // ==================================================

    const claimCommandResult =
      await claimPendingAgentCommand(agent, command.id, payloadForStorage, companyAgentAccess)

    /*
     * Outro processo do mesmo Agent pode ter vencido a
     * corrida entre o select de pendentes e este update.
     * Nesse caso nao reenviamos o comando fisico.
     */
    if (
      !claimCommandResult.rowCount
    ) {
      return sendJson(
        res,
        200,
        {
          command:
            null
        }
      )
    }

    // ==================================================
    // ENVIAR PARA O AGENT
    // ==================================================

    return sendJson(
      res,
      200,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          payload:
            payloadForAgent,

          status:
            'running',

          createdAt:
            command.created_at
        }
      }
    )
  }

// ======================================================
// REGISTRAR IMPRESSORA CONECTADA AO AGENT
// ======================================================

const registerConnectedAgentPrinter =
  async (
    agent,
    command
  ) => {
    if (
      !agent ||
      !command
    ) {
      return
    }

    if (
      command.command !==
      'connect_printer'
    ) {
      return
    }

    if (
      command.status !==
      'completed'
    ) {
      return
    }

    const result =
      command.result ||
      {}

    if (
      result.success ===
      false
    ) {
      return
    }

    const printer =
      result.printer ||
      command.payload
        ?.printer ||
      {}

    const connection =
      result.connection ||
      {}

    const connectionKey =
      String(
        connection.key ||
        ''
      ).trim()

    const protocol =
      String(
        printer.protocol ||
        ''
      )
        .trim()
        .toLowerCase()

    // ==================================================
    // SEGURANÃ‡A / CONSISTÃŠNCIA
    // ==================================================

    if (!connectionKey) {
      console.log(
        '[AgentPrinters] Conexao concluida sem connection_key.'
      )

      return
    }

    if (!protocol) {
      console.log(
        '[AgentPrinters] Conexao concluida sem protocolo.'
      )

      return
    }

    // ==================================================
    // NORMALIZAR DADOS
    // ==================================================

    const connectionType =
      String(
        printer.connectionType ||
        ''
      ).trim()

    const name =
      String(
        printer.name ||
        ''
      ).trim()

    const manufacturer =
      String(
        printer.manufacturer ||
        ''
      ).trim()

    const model =
      String(
        printer.model ||
        ''
      ).trim()

    const serial =
      String(
        printer.serial ||
        ''
      ).trim()

    const ip =
      String(
        printer.ip ||
        ''
      ).trim()

    const port =
      printer.port !==
        undefined &&
      printer.port !==
        null
        ? String(
            printer.port
          ).trim()
        : ''

    // ==================================================
    // METADATA NÃƒO SENSÃVEL
    // ==================================================
    //
    // Nunca colocar aqui:
    //
    // accessCode
    // password
    // token
    // secret
    //
    // ==================================================

    const metadata = {
      software:
        printer.software ||
        null,

      baudRate:
        printer.baudRate ||
        null,

      firmware:
        printer.firmware ||
        null,

      mock:
        printer.mock ===
        true,

      capabilities:
        connection.capabilities ||
        printer.capabilities ||
        {}
    }

    // ==================================================
    // UPSERT
    // ==================================================

    await tenantQuery(
      agent.tenant_id,
      `
        insert into agent_printers (
          tenant_id,
          agent_id,
          printer_id,
          connection_key,
          protocol,
          connection_type,
          name,
          manufacturer,
          model,
          serial,
          ip,
          port,
          status,
          last_error,
          metadata,
          connected_at,
          disconnected_at,
          last_seen_at,
          updated_at
        )
        values (
          $1,
          $2,
          null,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          $9,
          $10,
          $11,
          'connected',
          '',
          $12::jsonb,
          now(),
          null,
          now(),
          now()
        )

        on conflict (
          tenant_id,
          agent_id,
          connection_key
        )

        do update set
          protocol =
            excluded.protocol,

          connection_type =
            excluded.connection_type,

          name =
            excluded.name,

          manufacturer =
            excluded.manufacturer,

          model =
            excluded.model,

          serial =
            excluded.serial,

          ip =
            excluded.ip,

          port =
            excluded.port,

          status =
            'connected',

          last_error =
            '',

          metadata =
            excluded.metadata,

          connected_at =
            now(),

          disconnected_at =
            null,

          last_seen_at =
            now(),

          updated_at =
            now()
      `,
      [
        agent.tenant_id,
        agent.id,
        connectionKey,
        protocol,
        connectionType,
        name,
        manufacturer,
        model,
        serial,
        ip,
        port,

        JSON.stringify(
          metadata
        )
      ]
    )

    console.log(
      `[AgentPrinters] Impressora registrada: ${connectionKey}`
    )
  }

  // ======================================================
// ATUALIZAR ESTADO DA IMPRESSORA REGISTRADA
// ======================================================

// ======================================================
// ATUALIZAR ESTADO DA IMPRESSORA REGISTRADA
// ======================================================

const updateAgentPrinterFromCommand =
  async (
    agent,
    command
  ) => {
    if (
      !agent ||
      !command
    ) {
      return
    }

    // ==================================================
    // SOMENTE COMANDOS RELACIONADOS Ã€ IMPRESSORA
    // ==================================================

    const supportedCommands =
      new Set([
        'printer_status',
        'start_print',
        'printer_pause',
        'printer_resume',
        'printer_cancel',
        'disconnect_printer'
      ])

    if (
      !supportedCommands.has(
        command.command
      )
    ) {
      return
    }

    // ==================================================
    // agentPrinterId
    // ==================================================

    const agentPrinterId =
      String(
        command.payload
          ?.agentPrinterId ||
        ''
      ).trim()

    if (
      !agentPrinterId
    ) {
      console.log(
        `[AgentPrinters] Comando ${command.command} sem agentPrinterId.`
      )

      return
    }

    // ==================================================
    // SUCESSO / FALHA
    // ==================================================

    const commandSucceeded =
      command.status ===
        'completed' &&
      command.result
        ?.success !==
        false

    const errorMessage =
      commandSucceeded
        ? ''
        : String(
            command.result
              ?.error ||
            'Falha ao comunicar com a impressora.'
          ).slice(
            0,
            1000
          )

    // ==================================================
    // CLASSIFICAR COMANDO
    // ==================================================

    const isStatusCommand =
      command.command ===
        'printer_status'

    const isDisconnectCommand =
      command.command ===
        'disconnect_printer'

    const isOperationCommand =
      [
        'start_print',
        'printer_pause',
        'printer_resume',
        'printer_cancel',
        'disconnect_printer'
      ].includes(
        command.command
      )

    // ==================================================
    // CLASSIFICAR ERRO
    // ==================================================
    //
    // printer_status:
    //   trata erro como problema de comunicaÃ§Ã£o.
    //
    // pause / resume / cancel:
    //   trata erro como problema operacional.
    //
    // Quando o comando correspondente tem sucesso,
    // errorMessage serÃ¡ '', limpando o erro anterior
    // daquele tipo.
    //
    // ==================================================

    const connectionError =
      isStatusCommand
        ? errorMessage
        : null

    const operationError =
      isOperationCommand
        ? errorMessage
        : null

    // ==================================================
    // ESTADO DA CONEXÃƒO
    // ==================================================
    //
    // Nem toda falha significa que a impressora
    // desconectou.
    //
    // printer_status falhou:
    //   podemos considerar perda de comunicaÃ§Ã£o.
    //
    // pause/resume/cancel falhou:
    //   mantÃ©m o estado atual da conexÃ£o.
    //
    // Qualquer comando bem-sucedido prova que houve
    // comunicaÃ§Ã£o com a impressora.
    //
    // ==================================================

    const shouldMarkDisconnected =
      (
        isStatusCommand &&
        !commandSucceeded
      ) ||
      (
        isDisconnectCommand &&
        commandSucceeded
      )

    const shouldMarkConnected =
      commandSucceeded &&
      !isDisconnectCommand

    const connectionStatus =
      shouldMarkConnected
        ? 'connected'
        : shouldMarkDisconnected
          ? 'disconnected'
          : null

    // ==================================================
    // TELEMETRIA
    // ==================================================
    //
    // Somente printer_status concluÃ­do com sucesso
    // pode atualizar last_status.
    //
    // Em caso de falha, mantemos a Ãºltima telemetria
    // conhecida.
    //
    // ==================================================

    const telemetry =
      isStatusCommand &&
      commandSucceeded &&
      command.result
        ?.status &&
      typeof command.result.status ===
        'object'
        ? command.result.status
        : null

    // ==================================================
    // ATUALIZAR agent_printers
    // ==================================================

    const result =
      await tenantQuery(
        agent.tenant_id,
        `
          update agent_printers

          set
            status =
              case
                when $1::text is not null
                  then $1
                else status
              end,

            last_error =
              $2,

            last_connection_error =
              case
                when $3::text is not null
                  then $3
                else last_connection_error
              end,

            last_operation_error =
              case
                when $4::text is not null
                  then $4
                else last_operation_error
              end,

            last_seen_at =
              case
                when $5::boolean = true
                  then now()
                else last_seen_at
              end,

            disconnected_at =
              case
                when $5::boolean = true
                  then null

                when $6::boolean = true
                  then now()

                else
                  disconnected_at
              end,

            last_status =
              case
                when $7::jsonb is not null
                  then $7::jsonb
                else last_status
              end,

            updated_at =
              now()

          where tenant_id = $8
            and agent_id = $9
            and id = $10

          returning
            id,
            connection_key,
            status,
            last_error,
            last_connection_error,
            last_operation_error,
            last_status,
            last_seen_at,
            disconnected_at
        `,
        [
          connectionStatus,

          errorMessage,

          connectionError,

          operationError,

          shouldMarkConnected,

          shouldMarkDisconnected,

          telemetry
            ? JSON.stringify(
                telemetry
              )
            : null,

          agent.tenant_id,

          agent.id,

          agentPrinterId
        ]
      )

    // ==================================================
    // REGISTRO ATUALIZADO
    // ==================================================

    const updatedPrinter =
      result
        .rows[0]

    if (
      !updatedPrinter
    ) {
      console.log(
        `[AgentPrinters] agentPrinterId ${agentPrinterId} nao encontrado para o Agent ${agent.id}.`
      )

      return
    }

    // ==================================================
    // LOG
    // ==================================================

    if (
      commandSucceeded
    ) {
      console.log(
        `[AgentPrinters] Comando ${command.command} concluido: ${updatedPrinter.connection_key}`
      )

      return
    }

    if (
      shouldMarkDisconnected
    ) {
      console.log(
        `[AgentPrinters] Impressora marcada como desconectada: ${updatedPrinter.connection_key} - ${errorMessage}`
      )

      return
    }

    console.log(
      `[AgentPrinters] Erro operacional em ${command.command}: ${updatedPrinter.connection_key} - ${errorMessage}`
    )
  }

// ======================================================
// ATUALIZAR FILA DE IMPRESSAO A PARTIR DO COMANDO
// ======================================================

const isPrintStartUnconfirmed = (command) =>
  command.command === 'start_print' &&
  command.result?.result?.startConfirmation === 'unconfirmed'

const updatePrintJobFromCommand =
  async (
    agent,
    command
  ) => {
    if (
      !agent ||
      !command
    ) {
      return
    }

    const supportedCommands =
      new Set([
        'start_print',
        'printer_pause',
        'printer_resume',
        'printer_cancel'
      ])

    if (
      !supportedCommands.has(
        command.command
      )
    ) {
      return
    }

    const printJobId =
      String(
        command.payload
          ?.printJobId ||
        command.payload
          ?.job
          ?.id ||
        ''
      ).trim()

    const agentPrinterId =
      String(
        command.payload
          ?.agentPrinterId ||
        ''
      ).trim()

    if (
      command.command ===
        'start_print' &&
      !printJobId
    ) {
      return
    }

    const commandSucceeded =
      command.status ===
        'completed' &&
      command.result
        ?.success !==
        false

    if (
      command.command !==
      'start_print'
    ) {
      if (
        !agentPrinterId ||
        !commandSucceeded
      ) {
        return
      }

      const nextStatus =
        command.command ===
          'printer_pause'
          ? 'paused'
          : command.command ===
              'printer_resume'
            ? 'printing'
            : 'cancelled'

      // A printer control acknowledgment does not identify which print began.
      // Keep unresolved starts for the start/metrics reconciliation path.
      await tenantQuery(
        agent.tenant_id,
        `
          update print_jobs
          set
            status = $3,
            completed_at =
              case
                when $3 = 'cancelled'
                  then completed_at
                else completed_at
              end,
            cancelled_at =
              case
                when $3 = 'cancelled'
                  then now()
                else cancelled_at
              end,
            updated_at = now()
          where tenant_id = $1
            and agent_printer_id = $2
            and status in ('printing', 'paused')
        `,
        [
          agent.tenant_id,
          agentPrinterId,
          nextStatus
        ]
      )

      return
    }

    if (commandSucceeded && isPrintStartUnconfirmed(command)) {
      return
    }

    return tenantQuery(
      agent.tenant_id,
      `
        update print_jobs
        set
          status =
            case
              when $3::boolean = true
                then 'printing'
              when status = 'starting'
                then 'queued'
              else status
            end,

          started_at =
            case
              when $3::boolean = true
                then coalesce(started_at, now())
              else started_at
            end,

          notes =
            case
              when $3::boolean = false
                then concat_ws(
                  E'\\n',
                  nullif(notes, ''),
                  concat(
                    'Falha ao iniciar impressao: ',
                    left(
                      coalesce($4::text, 'Erro nao informado pelo Agent.'),
                      500
                    )
                  )
                )
              else notes
            end,

          updated_at = now()
        where tenant_id = $1
          and id = $2
          and status not in ('completed', 'cancelled', 'failed')
      `,
      [
        agent.tenant_id,
        printJobId,
        commandSucceeded,
        command.result
          ?.error ||
          ''
      ]
    )
  }

// ======================================================
// AGENT BAIXA ARQUIVO DE IMPRESSAO
// ======================================================

export const handleAgentPrintFileGet =
  async (
    req,
    res,
    url
  ) => {
    const agent =
      await authenticateAgentRequest(
        req
      )

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    const storageKey =
      String(
        url.searchParams.get(
          'key'
        ) ||
        ''
      ).trim()

    const printJobId =
      String(url.searchParams.get('printJobId') || '').trim()

    if (!storageKey || (printJobId && !/^\d+$/.test(printJobId))) {
      return sendJson(
        res,
        400,
        {
          error:
            'Chave do arquivo invalida'
        }
      )
    }

    const fileResult =
      await tenantQuery(
        agent.tenant_id,
        `
          select
            p.id,
            p.print_file_name,
            p.print_file_format,
            p.print_file_hash,
            p.print_file_size_bytes,
            p.print_file_storage_key
          from print_jobs j
          join products p
            on p.id = j.product_id
           and p.tenant_id = j.tenant_id
          join agent_printers ap
            on ap.id = j.agent_printer_id
           and ap.tenant_id = j.tenant_id
          where j.tenant_id = $1
            and ($4::bigint is null or j.id = $4)
            and p.print_file_storage_key = $2
            and ap.agent_id = $3
            and j.status in ('queued', 'starting', 'printing')
          union all
          select
            j.id,
            j.slicing_artifact_name as print_file_name,
            j.slicing_artifact_format as print_file_format,
            j.slicing_artifact_sha256 as print_file_hash,
            j.slicing_artifact_size_bytes as print_file_size_bytes,
            j.slicing_artifact_storage_key as print_file_storage_key
          from print_jobs j
          join agent_printers ap
            on ap.id = j.agent_printer_id
           and ap.tenant_id = j.tenant_id
          where j.tenant_id = $1
            and ($4::bigint is null or j.id = $4)
            and j.slicing_artifact_storage_key = $2
            and ap.agent_id = $3
            and j.status in ('queued', 'starting', 'printing')
          limit 1
        `,
        [
          agent.tenant_id,
          storageKey,
          agent.id,
          printJobId || null
        ]
      )

    const product =
      fileResult
        .rows[0]

    if (!product) {
      return sendJson(
        res,
        404,
        {
          error:
            'Arquivo nao encontrado'
        }
      )
    }

    try {
      const fullFile =
        await openPrintFileReadStream(
          storageKey
        )

      fullFile.stream.destroy()

      const rangeHeader =
        String(
          req.headers.range ||
          ''
        ).trim()

      let range =
        null

      if (rangeHeader) {
        const match =
          rangeHeader.match(
            /^bytes=(\d*)-(\d*)$/
          )

        if (!match) {
          res.writeHead(
            416,
            {
              'Content-Range':
                `bytes */${fullFile.sizeBytes}`
            }
          )
          return res.end()
        }

        const requestedStart =
          match[1] === ''
            ? null
            : Number(
                match[1]
              )
        const requestedEnd =
          match[2] === ''
            ? null
            : Number(
                match[2]
              )

        const start =
          requestedStart === null
            ? Math.max(
                0,
                fullFile.sizeBytes -
                  (requestedEnd || 0)
              )
            : requestedStart

        const end =
          requestedStart === null
            ? fullFile.sizeBytes - 1
            : Math.min(
                requestedEnd === null
                  ? fullFile.sizeBytes - 1
                  : requestedEnd,
                fullFile.sizeBytes - 1
              )

        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start >= fullFile.sizeBytes ||
          end < start
        ) {
          res.writeHead(
            416,
            {
              'Content-Range':
                `bytes */${fullFile.sizeBytes}`
            }
          )
          return res.end()
        }

        range = {
          start,
          end
        }
      }

      const file =
        await openPrintFileReadStream(
          storageKey,
          range || {}
        )

      const contentLength =
        range
          ? range.end - range.start + 1
          : file.sizeBytes

      res.writeHead(
        range ? 206 : 200,
        {
          'Content-Type':
            'application/octet-stream',
          'Content-Length':
            String(
              contentLength
            ),
          'Accept-Ranges':
            'bytes',
          ...(range
            ? {
                'Content-Range':
                  `bytes ${range.start}-${range.end}/${file.sizeBytes}`
              }
            : {}),
          'X-PrintFlow-File-Name':
            encodeURIComponent(
              product.print_file_name ||
              'print-file'
            ),
          'X-PrintFlow-File-Format':
            product.print_file_format ||
            '',
          'X-PrintFlow-File-Hash':
            product.print_file_hash ||
            '',
          'Access-Control-Allow-Origin':
            '*'
        }
      )

      file.stream.pipe(
        res
      )
    } catch (error) {
      return sendJson(
        res,
        404,
        {
          error:
            error.message ||
            'Arquivo nao encontrado'
        }
      )
    }
  }

// ======================================================
// AGENT FINALIZA COMANDO
// ======================================================

const completePrintStartReconciliation = async (agent, candidate, body) => {
  const conflict = message => Object.assign(new Error(message), { statusCode: 409 })
  const validId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value).toString() === value && BigInt(value) <= 9223372036854775807n
  const payload = candidate.payload
  if (!payload || payload.schemaVersion !== 1 || payload.tenantId !== agent.tenant_id ||
      payload.agentId !== String(agent.id) ||
      ![payload.agentId, payload.agentPrinterId, payload.printJobId, payload.startCommandId].every(validId) ||
      typeof payload.requestedByUserId !== 'string' || !payload.requestedByUserId.trim() || payload.requestedByUserId.length > 120 ||
      payload.requestedByUserId !== String(candidate.requested_by_user_id) || payload.outcome !== 'verified_stopped' ||
      typeof payload.reason !== 'string' || payload.reason !== payload.reason.trim() || payload.reason.length < 10 || payload.reason.length > 1000 ||
      typeof payload.requestedAt !== 'string' || !Number.isFinite(Date.parse(payload.requestedAt))) {
    throw conflict('Identidade da reconciliacao invalida.')
  }
  const result = body.result
  const evidence = result?.result
  if (typeof body.success !== 'boolean' || !result || typeof result !== 'object' || Array.isArray(result) ||
      result.success !== body.success || result.code === 'RECONCILIATION_LEASE_EXPIRED' || (body.success && (
        result.code !== 'PRINT_START_RECONCILED' || evidence?.reconciled !== true ||
        typeof evidence.alreadyResolved !== 'boolean' || evidence.outcome !== payload.outcome ||
        evidence.printJobId !== payload.printJobId || evidence.startCommandId !== payload.startCommandId ||
        evidence.agentPrinterId !== payload.agentPrinterId
      )) || (!body.success && (result.code === 'PRINT_START_RECONCILED' || evidence?.reconciled === true))) {
    throw conflict('Resultado da reconciliacao divergente da solicitacao.')
  }
  return withTenant(agent.tenant_id, async client => {
    // Lock the job before this reconciliation command, matching request creation.
    // Do not lock a start_print here: the watchdog locks starts before jobs.
    const jobs = await client.query(
      `select j.id, j.status, j.agent_printer_id
         from print_jobs j
         join agent_printers ap on ap.tenant_id = j.tenant_id and ap.id = $4
        where j.tenant_id = $1 and j.id = $2 and ap.agent_id = $3
        for update of j`,
      [agent.tenant_id, payload.printJobId, agent.id, payload.agentPrinterId]
    )
    if (!jobs.rowCount) throw Object.assign(new Error('Registro nao encontrado'), { statusCode: 404 })
    const locked = await client.query(
      `select id, agent_id, command, payload, status, result, requested_by_user_id, completed_at
         from agent_commands
        where id = $1 and agent_id = $2 and tenant_id = $3 and command = 'reconcile_print_start'
        for update`,
      [candidate.id, agent.id, agent.tenant_id]
    )
    const command = locked.rows[0]
    if (!command || !isDeepStrictEqual(command.payload, payload) ||
        String(command.requested_by_user_id) !== payload.requestedByUserId) {
      throw conflict('Solicitacao de reconciliacao foi alterada.')
    }
    const leaseTimeout = {
      success: false, error: 'O Agent nao concluiu o comando dentro do tempo esperado.',
      code: 'RECONCILIATION_LEASE_EXPIRED', reconciliationCommandId: String(command.id)
    }
    const expiredLease = command.status === 'failed' && isDeepStrictEqual(command.result, leaseTimeout)
    if (['completed', 'failed'].includes(command.status) && !expiredLease) {
      const replayResult = value => value?.success === true
        ? { ...value, result: { ...value.result, alreadyResolved: false } }
        : value
      if (command.status !== (body.success ? 'completed' : 'failed') ||
          !isDeepStrictEqual(replayResult(command.result), replayResult(result))) {
        throw conflict('Conclusao ja registrada com resultado diferente.')
      }
      return command
    }
    if (command.status !== 'running' && !expiredLease) throw conflict('Reconciliacao nao esta em execucao.')
    if (body.success || expiredLease) {
      const starts = await client.query(
        `select id, agent_id, payload, status, result
           from agent_commands
          where tenant_id = $1 and command = 'start_print'
            and coalesce(nullif(payload->>'printJobId', ''), payload->'job'->>'id') = $2::text
          order by id desc limit 1`,
        [agent.tenant_id, payload.printJobId]
      )
      const start = starts.rows[0]
      if (jobs.rows[0].status !== 'starting' || String(jobs.rows[0].agent_printer_id) !== payload.agentPrinterId ||
          !start || String(start.id) !== payload.startCommandId || String(start.agent_id) !== payload.agentId ||
          String(start.payload?.printJobId || start.payload?.job?.id || '') !== payload.printJobId ||
          String(start.payload?.agentPrinterId || '') !== payload.agentPrinterId || start.status !== 'completed' ||
          start.result?.success === false || start.result?.result?.success === false ||
          start.result?.result?.startConfirmation !== 'unconfirmed') {
        throw conflict('Tentativa de inicio vigente nao e elegivel para esta reconciliacao.')
      }
      const resolved = await client.query(
        `select id from agent_commands completed_reconciliation
          where tenant_id = $1 and command = 'reconcile_print_start' and status = 'completed'
            and id <> $2 and payload->>'printJobId' = $3::text and payload->>'startCommandId' = $4::text
          limit 1`,
        [agent.tenant_id, command.id, payload.printJobId, payload.startCommandId]
      )
      if (resolved.rowCount) throw conflict('Esta tentativa ja possui outra reconciliacao concluida.')
    }
    const updated = await client.query(
      `update agent_commands
          set status = $1, result = $2::jsonb, completed_at = now(), lease_expires_at = null
        where id = $3 and agent_id = $4 and tenant_id = $5
          and command = 'reconcile_print_start'
          and (status = 'running' or (status = 'failed' and result = $6::jsonb))
        returning id, command, status, result, completed_at`,
      [body.success ? 'completed' : 'failed', JSON.stringify(result), command.id, agent.id, agent.tenant_id, JSON.stringify(leaseTimeout)]
    )
    if (!updated.rowCount) throw conflict('Reconciliacao deixou de estar em execucao.')
    await writeAuditEvent(agent.tenant_id, {
      action: body.success ? 'print_job.start_reconciled' : 'agent.command.failed',
      actorType: 'agent', actorId: String(agent.id), entityType: 'print_job', entityId: payload.printJobId,
      details: { command: 'reconcile_print_start', reconciliationCommandId: String(command.id),
        startCommandId: payload.startCommandId, agentPrinterId: payload.agentPrinterId,
        outcome: payload.outcome, requestedByUserId: payload.requestedByUserId, success: body.success }
    }, client)
    // verified_stopped closes only a local safety interlock. It neither proves
    // that nothing printed nor authorizes inventory, metrics or job transitions.
    return updated.rows[0]
  })
}

export const handleAgentCommandComplete =
  async (
    req,
    res,
    commandId
  ) => {
    const agentId =
      String(
        req.headers[
          'x-agent-id'
        ] ||
        ''
      ).trim()

    const agentSecret =
      String(
        req.headers[
          'x-agent-secret'
        ] ||
        ''
      ).trim()

    // ==================================================
    // VALIDAR CREDENCIAIS
    // ==================================================

    if (
      !agentId ||
      !agentSecret
    ) {
      return sendJson(
        res,
        401,
        {
          error:
            'Credenciais do Agent obrigatorias'
        }
      )
    }

    const secretHash =
      crypto
        .createHash(
          'sha256'
        )
        .update(
          agentSecret
        )
        .digest(
          'hex'
        )

    // ==================================================
    // AUTENTICAR AGENT
    // ==================================================

    const agentResult =
      await query(
        `
          select
            id,
            tenant_id
          from agents
          where id = $1
            and (
              secret_hash = $2
              or (
                pending_secret_hash = $2
                and pending_secret_expires_at > now()
              )
            )
            and secret_hash is not null
            and status <> 'revoked'
          limit 1
        `,
        [
          agentId,
          secretHash
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        401,
        {
          error:
            'Agent invalido'
        }
      )
    }

    // ==================================================
    // LER RESULTADO
    // ==================================================

    const body =
      await readJsonBody(
        req
      )

    const success =
      body.success !==
      false

    const result =
      body.result ||
      {}

    const status =
      success
        ? 'completed'
        : 'failed'

    // ==================================================
    // FINALIZAR COMANDO
    // ==================================================
    //
    // TambÃ©m retornamos payload porque,
    // no caso do connect_printer,
    // precisamos dos dados nÃ£o sensÃ­veis
    // da impressora.
    //
    // O accessCode jÃ¡ foi removido do
    // payload quando o Agent buscou
    // o comando.
    // ==================================================

    const commandResult =
      await query(
        `
          update agent_commands

          set
            status = $1,

            result =
              $2::jsonb,

            payload = case
              when command = 'connect_printer'
                then jsonb_set(coalesce(payload, '{}'::jsonb), '{options}', '{}'::jsonb, true)
              else payload
            end,

            completed_at =
              now(),

            lease_expires_at =
              null

          where id = $3
            and agent_id = $4
            and tenant_id = $5
            and status = 'running'
            and command <> 'reconcile_print_start'

          returning
            id,
            agent_id,
            command,
            payload,
            status,
            result,
            created_at,
            started_at,
            completed_at
        `,
        [
          status,

          JSON.stringify(
            result
          ),

          commandId,
          agent.id,
          agent.tenant_id
        ]
      )

    const command =
      commandResult
        .rows[0]

    if (!command) {
      /*
       * A resposta HTTP pode se perder depois de o servidor
       * persistir a conclusao. O Agent conserva uma outbox e
       * reenviara o mesmo complete; devolvemos o resultado
       * terminal sem executar novamente os efeitos colaterais.
       */
      const existingResult =
        await query(
          `
            select
              id,
              command,
              payload,
              requested_by_user_id,
              status,
              result,
              completed_at
            from agent_commands
            where id = $1
              and agent_id = $2
              and tenant_id = $3
              and status in ('running', 'completed', 'failed')
            limit 1
          `,
          [
            commandId,
            agent.id,
            agent.tenant_id
          ]
        )

      let existing =
        existingResult.rows[0]

      if (existing?.command === 'reconcile_print_start') {
        try {
          existing = await completePrintStartReconciliation(agent, existing, body)
        } catch (error) {
          if ([404, 409].includes(error.statusCode)) return sendJson(res, error.statusCode, { error: error.message })
          throw error
        }
      }

      if (existing && ['completed', 'failed'].includes(existing.status)) {
        return sendJson(
          res,
          200,
          {
            command: {
              id:
                String(
                  existing.id
                ),

              type:
                existing.command,

              status:
                existing.status,

              result:
                existing.result,

              completedAt:
                existing.completed_at
            }
          }
        )
      }

      return sendJson(
        res,
        404,
        {
          error:
            'Comando nao encontrado'
        }
      )
    }

    // ==================================================
    // REGISTRAR IMPRESSORA SOMENTE SE CONECTOU
    // ==================================================

    if (
      command.command ===
        'connect_printer' &&
      command.status ===
        'completed'
    ) {
      try {
        await registerConnectedAgentPrinter(
          agent,
          command
        )
      } catch (
        error
      ) {
        /*
         * A conexÃ£o da impressora jÃ¡ aconteceu.
         *
         * Uma falha ao registrar no banco nÃ£o deve
         * transformar o comando fÃ­sico em failed.
         *
         * Mas registramos o erro no servidor.
         */
        console.error(
          '[AgentPrinters] Falha ao registrar impressora conectada:',
          error
        )
      }
    }

// ======================================================
// ATUALIZAR ESTADO DA IMPRESSORA
// ======================================================

try {
  await updateAgentPrinterFromCommand(
    agent,
    command
  )
} catch (
  error
) {
  console.error(
    '[AgentPrinters] Falha ao atualizar estado da impressora:',
    error
  )
}

let printJobUpdate
try {
  printJobUpdate = await updatePrintJobFromCommand(
    agent,
    command
  )
} catch (
  error
) {
  console.error(
    '[PrintJobs] Falha ao atualizar fila de impressao:',
    error
  )
}

try {
  const printJobId = String(command.payload?.printJobId || '')
  const commandLabel = String(command.command || 'comando').replace(/_/g, ' ')
  await writeAuditEvent(agent.tenant_id, {
    action: `agent.command.${command.status}`,
    actorType: 'agent',
    actorId: String(agent.id),
    entityType: printJobId ? 'print_job' : 'agent_command',
    entityId: printJobId || String(command.id),
    details: { command: command.command, success: command.status === 'completed' }
  })

  if (command.status === 'failed') {
    await writeOperationalNotification(agent.tenant_id, {
      type: 'agent.command_failed', severity: 'error',
      title: 'Comando da impressora falhou',
      message: `${commandLabel} falhou no Agent. ${String(command.result?.error || '').slice(0, 300)}`.trim(),
      entityType: printJobId ? 'print_job' : 'agent_command', entityId: printJobId || String(command.id),
      dedupeKey: `command-failed:${command.id}`
    })
  } else if (command.command === 'start_print' && !isPrintStartUnconfirmed(command) && (!printJobId || printJobUpdate?.rowCount > 0)) {
    await writeOperationalNotification(agent.tenant_id, {
      type: 'print.started', severity: 'success', title: 'Impressao iniciada',
      message: 'O Agent confirmou o inicio da impressao.',
      entityType: 'print_job', entityId: printJobId || String(command.id),
      dedupeKey: `print-started:${command.id}`
    })
  }

} catch (error) {
  console.error('[Operations] Falha ao registrar evento operacional:', error)
}

    // ==================================================
    // RESPOSTA PARA O AGENT
    // ==================================================

    return sendJson(
      res,
      200,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          status:
            command.status,

          result:
            command.result,

          completedAt:
            command.completed_at
        }
      }
    )
  }
export const handleAgentCommandProgress = async (req, res, commandId) => {
  const agent = await authenticateAgentRequest(req)
  if (!agent) return sendJson(res, 401, { error: 'Agent invalido' })
  if (!/^\d{1,20}$/.test(String(commandId || ''))) return sendJson(res, 400, { error: 'Comando invalido.' })

  const body = await readJsonBody(req)
  const progress = normalizeAgentCommandProgress(body?.progress)
  if (!progress) return sendJson(res, 400, { error: 'Progresso de discovery invalido.' })

  const updated = await query(`
    update agent_commands
       set progress = $1::jsonb
     where id = $2
       and agent_id = $3
       and tenant_id = $4
       and command = 'discover_printers'
       and status = 'running'
    returning id
  `, [JSON.stringify(progress), commandId, agent.id, agent.tenant_id])

  if (!updated.rows[0]) return sendJson(res, 409, { error: 'Discovery nao esta mais em andamento.' })
  return sendJson(res, 200, { accepted: true, progress })
}

// ======================================================
// FRONTEND CONSULTA RESULTADO DO COMANDO
// ======================================================

export const handleAgentCommandGet =
  async (
    req,
    res,
    commandId
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    if (!commandId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Comando obrigatorio'
        }
      )
    }

    const result =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            agent_id,
            command,
            payload,
            status,
            result,
            progress,
            created_at,
            started_at,
            completed_at
          from agent_commands
          where tenant_id = $1
            and id = $2
          limit 1
        `,
        [
          user.tenantId,
          commandId
        ]
      )

    const command =
      result.rows[0]

    if (!command) {
      return sendJson(
        res,
        404,
        {
          error:
            'Comando nao encontrado'
        }
      )
    }

    if (
      command.command === 'connect_printer' &&
      ['completed', 'failed'].includes(command.status)
    ) {
      const scrubbedPayload = stripPrinterConnectionSecrets(command.payload || {})
      if (JSON.stringify(scrubbedPayload) !== JSON.stringify(command.payload || {})) {
        await tenantQuery(
          user.tenantId,
          `
            update agent_commands
            set payload = $3::jsonb
            where tenant_id = $1
              and id = $2
              and command = 'connect_printer'
              and status in ('completed', 'failed')
          `,
          [user.tenantId, commandId, JSON.stringify(scrubbedPayload)]
        )
        command.payload = scrubbedPayload
      }
    }

    return sendJson(
      res,
      200,
      {
        command: {
          id:
            String(
              command.id
            ),

          agentId:
            String(
              command.agent_id
            ),

          type:
            command.command,

          payload:
            redactCommandSecrets(command.payload || {}),

          status:
            command.status,

          result:
            redactCommandSecrets(command.result || null),

          progress:
            redactCommandSecrets(command.progress || null),

          createdAt:
            command.created_at,

          startedAt:
            command.started_at,

          completedAt:
            command.completed_at
        }
      }
    )
  }

// ======================================================
// CONECTAR IMPRESSORA
// ======================================================

export const handleAgentConnectPrinterCreate =
  async (
    req,
    res,
    agentId
  ) => {
    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    // ==================================================
    // CONFIRMAR AGENT DO TENANT
    // ==================================================

    const agentResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            machine_name
          from agents
          where tenant_id = $1
            and id = $2
          limit 1
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    // ==================================================
    // LER DADOS DA IMPRESSORA
    // ==================================================

    const body =
      await readJsonBody(
        req
      )

    const printer =
      body?.printer

    const options =
      body?.options ||
      {}

    if (!printer) {
      return sendJson(
        res,
        400,
        {
          error:
            'Dados da impressora obrigatorios'
        }
      )
    }

    const protocol =
      String(
        printer.protocol ||
        ''
      )
        .trim()
        .toLowerCase()

    if (!protocol) {
      return sendJson(
        res,
        400,
        {
          error:
            'Protocolo da impressora obrigatorio'
        }
      )
    }

    // ==================================================
    // PROTOCOLOS SUPORTADOS
    // ==================================================

    const supportedProtocols =
      new Set([
        'bambu',
        'moonraker',
        'octoprint',
        'prusalink',
        'marlin'
      ])

    if (
      !supportedProtocols.has(
        protocol
      )
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Protocolo de impressora nao suportado'
        }
      )
    }

    // ==================================================
    // VALIDAÃ‡ÃƒO BAMBU
    // ==================================================

    let normalizedConnection
    try {
      normalizedConnection = validatePrinterConnectionRequest({ printer, options })
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message })
    }

    const safeOptions = encryptPrinterConnectionOptions({
      tenantId: user.tenantId,
      agentId: agent.id,
      protocol: normalizedConnection.printer.protocol,
      options: normalizedConnection.options
    })
    // ==================================================
    // CRIAR PAYLOAD
    // ==================================================

    const payload = {
      printer: {
        ...normalizedConnection.printer,

        protocol
      },

      options:
        safeOptions
    }

    // ==================================================
    // CRIAR COMANDO
    // ==================================================

    const commandResult =
      await tenantQuery(
        user.tenantId,
        `
          insert into agent_commands (
            tenant_id,
            agent_id,
            command,
            payload,
            status,
            requested_by_user_id
          )
          values (
            $1,
            $2,
            'connect_printer',
            $3::jsonb,
            'pending',
            $4
          )

          returning
            id,
            command,
            status,
            created_at
        `,
        [
          user.tenantId,
          agent.id,

          JSON.stringify(
            payload
          ),
          String(user.id)
        ]
      )

    const command =
      commandResult
        .rows[0]

    publishAgentCommandAvailable({
      agentId:
        agent.id
    })

    return sendJson(
      res,
      201,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          status:
            command.status,

          createdAt:
            command.created_at
        },

        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name
        }
      }
    )
  }

// ======================================================
// CONSULTAR STATUS DA IMPRESSORA
// ======================================================

// ======================================================
// CONSULTAR STATUS DA IMPRESSORA
// ======================================================

export const handleAgentPrinterStatusCreate =
  async (
    req,
    res,
    agentId
  ) => {
    // ==================================================
    // AUTENTICAR USUÃRIO
    // ==================================================

    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    // ==================================================
    // VALIDAR AGENT
    // ==================================================

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    // ==================================================
    // CONFIRMAR QUE O AGENT PERTENCE AO TENANT
    // ==================================================

    const agentResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            machine_name

          from agents

          where tenant_id = $1
            and id = $2

          limit 1
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    // ==================================================
    // LER agentPrinterId
    // ==================================================

    const body =
      await readJsonBody(
        req
      )

    const agentPrinterId =
      String(
        body?.agentPrinterId ||
        ''
      ).trim()

    if (!agentPrinterId) {
      return sendJson(
        res,
        400,
        {
          error:
            'agentPrinterId obrigatorio'
        }
      )
    }

    // ==================================================
    // BUSCAR IMPRESSORA CONFIÃVEL NO BANCO
    // ==================================================

    const printerResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            agent_id,
            printer_id,
            connection_key,
            protocol,
            connection_type,
            name,
            manufacturer,
            model,
            serial,
            ip,
            port,
            status,
            metadata

          from agent_printers

          where tenant_id = $1
            and agent_id = $2
            and id = $3

          limit 1
        `,
        [
          user.tenantId,
          agent.id,
          agentPrinterId
        ]
      )

    const storedPrinter =
      printerResult
        .rows[0]

    if (!storedPrinter) {
      return sendJson(
        res,
        404,
        {
          error:
            'Impressora do Agent nao encontrada'
        }
      )
    }

    // ==================================================
    // MONTAR OBJETO CONFIÃVEL
    // ==================================================

    const printer = {
      protocol:
        storedPrinter.protocol,

      connectionType:
        storedPrinter.connection_type,

      name:
        storedPrinter.name,

      manufacturer:
        storedPrinter.manufacturer,

      model:
        storedPrinter.model,

      serial:
        storedPrinter.serial,

      ip:
        storedPrinter.ip,

      port:
        storedPrinter.port
          ? Number(
              storedPrinter.port
            )
          : undefined
    }

    // ==================================================
    // ADICIONAR METADATA NÃƒO SENSÃVEL
    // ==================================================

    if (
      storedPrinter.metadata &&
      typeof storedPrinter.metadata ===
        'object'
    ) {
      if (
        storedPrinter.metadata.software
      ) {
        printer.software =
          storedPrinter.metadata.software
      }

      if (
        storedPrinter.metadata.baudRate
      ) {
        printer.baudRate =
          Number(
            storedPrinter.metadata.baudRate
          )
      }

      if (
        storedPrinter.metadata.firmware
      ) {
        printer.firmware =
          storedPrinter.metadata.firmware
      }

      if (
        storedPrinter.metadata.mock ===
        true
      ) {
        printer.mock =
          true
      }
    }

    // ==================================================
    // CRIAR PAYLOAD DO COMANDO
    // ==================================================

    const payload = {
      agentPrinterId:
        String(
          storedPrinter.id
        ),

      connectionKey:
        storedPrinter.connection_key,

      printer
    }

    // ==================================================
    // CRIAR COMANDO
    // ==================================================

    const commandResult =
      await tenantQuery(
        user.tenantId,
        `
          insert into agent_commands (
            tenant_id,
            agent_id,
            command,
            payload,
            status,
            requested_by_user_id
          )

          values (
            $1,
            $2,
            'printer_status',
            $3::jsonb,
            'pending',
            $4
          )

          returning
            id,
            command,
            status,
            created_at
        `,
        [
          user.tenantId,
          agent.id,

          JSON.stringify(
            payload
          ),
          String(user.id)
        ]
      )

    const command =
      commandResult
        .rows[0]

    publishAgentCommandAvailable({
      agentId:
        agent.id
    })

    // ==================================================
    // RETORNO
    // ==================================================

    return sendJson(
      res,
      201,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          status:
            command.status,

          createdAt:
            command.created_at
        },

        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name
        },

        printer: {
          id:
            String(
              storedPrinter.id
            ),

          connectionKey:
            storedPrinter.connection_key,

          protocol:
            storedPrinter.protocol,

          name:
            storedPrinter.name
        }
      }
    )
  }

// ======================================================
// CONTROLE DA IMPRESSORA
// pause / resume / cancel / disconnect
// ======================================================

export const handleAgentPrinterControlCreate =
  async (
    req,
    res,
    agentId,
    action
  ) => {
    // ==================================================
    // AUTENTICAR USUÃRIO
    // ==================================================

    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    // ==================================================
    // VALIDAR AGENT
    // ==================================================

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    // ==================================================
    // AÃ‡Ã•ES PERMITIDAS
    // ==================================================

    if (
      !isAgentPrinterControlAction(
        action
      )
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Acao de controle invalida'
        }
      )
    }

    // ==================================================
    // VALIDAR AGENT DO TENANT
    // ==================================================

    const agentResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            machine_name

          from agents

          where tenant_id = $1
            and id = $2

          limit 1
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    // ==================================================
    // LER agentPrinterId
    // ==================================================

    const body =
      await readJsonBody(
        req
      )

    const agentPrinterId =
      String(
        body?.agentPrinterId ||
        ''
      ).trim()

    const printJobId =
      String(
        body?.printJobId ||
        ''
      ).trim()

    if (!agentPrinterId) {
      return sendJson(
        res,
        400,
        {
          error:
            'agentPrinterId obrigatorio'
        }
      )
    }

    if (
      ['start', 'slice'].includes(action) &&
      !printJobId
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'printJobId obrigatorio'
        }
      )
    }

    // ==================================================
    // BUSCAR IMPRESSORA CONFIÃVEL
    // ==================================================

    const printerResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            agent_id,
            printer_id,
            connection_key,
            protocol,
            connection_type,
            name,
            manufacturer,
            model,
            serial,
            ip,
            port,
            status,
            metadata

          from agent_printers

          where tenant_id = $1
            and agent_id = $2
            and id = $3

          limit 1
        `,
        [
          user.tenantId,
          agent.id,
          agentPrinterId
        ]
      )

    const storedPrinter =
      printerResult
        .rows[0]

    if (!storedPrinter) {
      return sendJson(
        res,
        404,
        {
          error:
            'Impressora do Agent nao encontrada'
        }
      )
    }

    if (
      !isAgentPrinterActionSupported(
        storedPrinter.metadata,
        action
      )
    ) {
      return sendJson(
        res,
        400,
        {
          error:
            'Esta impressora nao oferece esta operacao remota.'
        }
      )
    }

    let printJob =
      null
    let storedJob =
      null

    if (
      ['start', 'slice'].includes(action)
    ) {
      const jobResult =
        await tenantQuery(
          user.tenantId,
          `
            select
              j.id,
              j.order_id,
              o.external_id,
              j.product_id,
              coalesce(p.name, j.title) as product_name,
              j.printer_id,
              j.agent_printer_id,
              j.source,
              j.title,
              j.quantity,
              j.priority,
              j.status,
              j.notes,
              j.slicer_profile_id,
              j.slicer_profile_version,
              j.slicing_artifact_name,
              j.slicing_artifact_format,
              j.slicing_artifact_sha256,
              j.slicing_artifact_size_bytes,
              j.slicing_artifact_storage_key,
              p.dimensions,
              p.weight,
              p.layer_height,
              p.infill,
              p.print_file_name,
              p.print_file_format,
              p.print_file_hash,
              p.print_file_size_bytes,
              p.print_file_storage_key,
              p.print_profile,
              p.compatibility,
              p.validation_status,
              p.validation_message,
              pr.maker as catalog_printer_manufacturer,
              pr.model as catalog_printer_model,
              pr.volume as printer_volume,
              pr.agent_protocol as printer_protocol,
              pr.nozzle_mm as printer_nozzle_mm,
              pr.min_layer_height as printer_min_layer_height,
              pr.max_layer_height as printer_max_layer_height,
              f.material as filament_material

            from print_jobs j

            left join orders o
              on o.id = j.order_id
             and o.tenant_id = j.tenant_id

            left join products p
              on p.id = j.product_id
             and p.tenant_id = j.tenant_id

            left join printers pr
              on pr.id = j.printer_id
             and pr.tenant_id = j.tenant_id

            left join filaments f
              on f.id = p.filament_id
             and f.tenant_id = p.tenant_id

            where j.tenant_id = $1
              and j.id = $2
              and j.printer_id is not distinct from $3::bigint
              and j.agent_printer_id is not distinct from $4::bigint

            limit 1
          `,
          [
            user.tenantId,
            printJobId,
            storedPrinter.printer_id,
            storedPrinter.id
          ]
        )

      storedJob =
        jobResult
          .rows[0]

      if (!storedJob) {
        return sendJson(
          res,
          404,
          {
            error:
              'Item da fila nao encontrado'
          }
        )
      }

      if (action === 'slice' && storedJob.slicing_artifact_storage_key) {
        return sendJson(res, 409, { error: 'Este Production Job ja possui um G-code preparado.' })
      }
      if (action === 'slice' && String(storedJob.print_file_format || '').toLowerCase() !== '3mf') {
        return sendJson(res, 400, { error: 'Preparar G-code requer um arquivo fonte 3MF.' })
      }

      let slicingPrintProfile = null
      if (action === 'slice') {
        try {
          slicingPrintProfile = resolvePrintProfileForSlicing(storedJob)
        } catch (error) {
          return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Receita de fatiamento invalida.' })
        }
      }

      const validation =
        validatePrintCompatibility(
          {
            product: {
              ...createPrintCompatibilityTarget(storedJob, action),
              validation_status:
                storedJob.validation_status,
              compatibility:
                storedJob.compatibility ||
                {},
              print_profile:
                slicingPrintProfile || storedJob.print_profile ||
                {}
            },

            printer: {
              ...storedPrinter,
              volume:
                storedJob.printer_volume,
              nozzle_mm:
                storedJob.printer_nozzle_mm,
              min_layer_height:
                storedJob.printer_min_layer_height,
              max_layer_height:
                storedJob.printer_max_layer_height,
              agent_protocol:
                storedJob.printer_protocol ||
                storedPrinter.protocol
            },

            filament: {
              material:
                storedJob.filament_material ||
                ''
            },

            job: {
              quantity:
                Number(
                  storedJob.quantity ??
                  0
                )
            }
          }
        )

      if (
        !validation.valid
      ) {
        return sendJson(
          res,
          400,
          {
            error:
              validation.errors[0] ||
              'Produto incompativel com a impressora selecionada.',

            validation
          }
        )
      }

      printJob = {
        id:
          String(
            storedJob.id
          ),

        orderId:
          storedJob.order_id
            ? String(
                storedJob.order_id
              )
            : '',

        externalOrderId:
          storedJob.external_id ||
          '',

        productId:
          storedJob.product_id
            ? String(
                storedJob.product_id
              )
            : '',

        productName:
          storedJob.product_name ||
          '',

        printerId:
          storedJob.printer_id
            ? String(
                storedJob.printer_id
              )
            : '',

        agentPrinterId:
          storedJob.agent_printer_id
            ? String(
                storedJob.agent_printer_id
              )
            : '',

        source:
          storedJob.source ||
          'manual',

        title:
          storedJob.title ||
          storedJob.product_name ||
          '',

        quantity:
          Number(
            storedJob.quantity ??
            1
          ),

        priority:
          Number(
            storedJob.priority ||
            0
          ),

        status:
          storedJob.status ||
          'queued',

        notes:
          storedJob.notes ||
          '',

        printFile: storedJob.slicing_artifact_storage_key
          ? {
              name: storedJob.slicing_artifact_name || '',
              format: storedJob.slicing_artifact_format || 'gcode',
              hash: storedJob.slicing_artifact_sha256 || '',
              sizeBytes: Number(storedJob.slicing_artifact_size_bytes || 0),
              storageKey: storedJob.slicing_artifact_storage_key
            }
          : {
              name: storedJob.print_file_name || '',
              format: storedJob.print_file_format || '',
              hash: storedJob.print_file_hash || '',
              sizeBytes: Number(storedJob.print_file_size_bytes || 0),
              storageKey: storedJob.print_file_storage_key || ''
            },

        slicerProfile: storedJob.slicer_profile_id
          ? { id: storedJob.slicer_profile_id, version: storedJob.slicer_profile_version || '' }
          : null,

        printProfile:
          action === 'slice'
            ? slicingPrintProfile
            : resolvePrintProfileForSlicedArtifact(storedJob.print_profile, Boolean(storedJob.slicing_artifact_storage_key), storedJob.slicer_profile_id),

        filamentMaterial:
          storedJob.filament_material ||
          '',

        compatibility:
          storedJob.compatibility ||
          {},

        validationStatus:
          storedJob.validation_status ||
          'needs_validation',

        validationWarnings:
          validation.warnings ||
          ''
      }
    }

    // ==================================================
    // MONTAR OBJETO CONFIÃVEL
    // ==================================================

    const printer = {
      protocol:
        storedPrinter.protocol,

      connectionType:
        storedPrinter.connection_type,

      name:
        storedPrinter.name,

      manufacturer:
        storedPrinter.manufacturer ||
        storedJob?.catalog_printer_manufacturer,

      model:
        storedPrinter.model ||
        storedJob?.catalog_printer_model,

      serial:
        storedPrinter.serial,

      ip:
        storedPrinter.ip,

      port:
        storedPrinter.port
          ? Number(
              storedPrinter.port
            )
          : undefined
    }

    if (action === 'slice') {
      const nozzleMm = Number(storedJob?.printer_nozzle_mm)
      if (Number.isFinite(nozzleMm) && nozzleMm > 0) {
        printer.nozzleMm = nozzleMm
      }
    }

    // ==================================================
    // METADATA NÃƒO SENSÃVEL
    // ==================================================

    if (
      storedPrinter.metadata &&
      typeof storedPrinter.metadata ===
        'object'
    ) {
      if (
        storedPrinter.metadata.software
      ) {
        printer.software =
          storedPrinter.metadata.software
      }

      if (
        storedPrinter.metadata.baudRate
      ) {
        printer.baudRate =
          Number(
            storedPrinter.metadata.baudRate
          )
      }

      if (
        storedPrinter.metadata.firmware
      ) {
        printer.firmware =
          storedPrinter.metadata.firmware
      }

      if (
        storedPrinter.metadata.mock ===
        true
      ) {
        printer.mock =
          true
      }
    }

    // ==================================================
    // DEFINIR COMANDO
    // ==================================================

    const commandType =
      action ===
        'disconnect'
        ? 'disconnect_printer'
        : action ===
            'start'
          ? 'start_print'
          : action === 'slice'
            ? 'slice_print_job'
          : `printer_${action}`

    // ==================================================
    // PAYLOAD
    // ==================================================

    const payload = {
      agentPrinterId:
        String(
          storedPrinter.id
        ),

      connectionKey:
        storedPrinter.connection_key,

      printer,

      ...(printJob
        ? {
            printJobId:
              printJob.id,

            job:
              printJob
          }
        : {})
    }

    // ==================================================
    // CRIAR COMANDO
    // ==================================================

    let commandResult

    try {
      commandResult =
        await withTenant(
          user.tenantId,
          async (client) => {
            if (
              action ===
              'start'
            ) {
              if (printJobId) {
                await ensureFulfillmentPrintJobMaterial({ client, tenantId: user.tenantId, printJobId })
              }

              const reserveResult =
                await client.query(
                  `
                    update print_jobs
                    set
                      status = 'starting',
                      started_at = coalesce(started_at, now()),
                      updated_at = now()
                    where tenant_id = $1
                      and id = $2
                      and printer_id is not distinct from $3::bigint
                      and agent_printer_id is not distinct from $4::bigint
                      and status = 'queued'
                      and not exists (
                        select 1
                        from print_jobs active
                        where active.tenant_id = print_jobs.tenant_id
                          and active.id <> print_jobs.id
                          and active.printer_id is not distinct from print_jobs.printer_id
                          and active.agent_printer_id is not distinct from print_jobs.agent_printer_id
                          and active.status in ('starting', 'printing', 'paused')
                      )
                    returning id
                  `,
                  [
                    user.tenantId,
                    printJobId,
                    storedPrinter.printer_id,
                    storedPrinter.id
                  ]
                )

              if (
                !reserveResult.rowCount
              ) {
                const error =
                  new Error(
                    'Esta impressora ja possui uma impressao em andamento ou este item nao esta mais na fila.'
                  )

                error.statusCode =
                  409

                throw error
              }
            }

            return client.query(
              `
                insert into agent_commands (
                  tenant_id,
                  agent_id,
                  command,
                  payload,
                  status,
                  requested_by_user_id
                )

                values (
                  $1,
                  $2,
                  $3,
                  $4::jsonb,
                  'pending',
                  $5
                )

                returning
                  id,
                  command,
                  status,
                  created_at
              `,
              [
                user.tenantId,
                agent.id,
                commandType,

                JSON.stringify(
                  payload
                ),
                String(user.id)
              ]
            )
          }
        )
    } catch (error) {
      if (
        error.statusCode ===
        409
      ) {
        return sendJson(
          res,
          409,
          {
            error:
              error.message
          }
        )
      }

      throw error
    }

    const command =
      commandResult
        .rows[0]

    publishAgentCommandAvailable({
      agentId:
        agent.id
    })

    // ==================================================
    // RETORNO
    // ==================================================

    return sendJson(
      res,
      201,
      {
        command: {
          id:
            String(
              command.id
            ),

          type:
            command.command,

          status:
            command.status,

          createdAt:
            command.created_at
        },

        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name
        },

        printer: {
          id:
            String(
              storedPrinter.id
            ),

          connectionKey:
            storedPrinter.connection_key,

          protocol:
            storedPrinter.protocol,

          name:
            storedPrinter.name
        }
      }
    )
  }

// ======================================================
// LISTAR IMPRESSORAS REGISTRADAS DO AGENT
// ======================================================

export const handleAgentPrintersList =
  async (
    req,
    res,
    agentId
  ) => {
    // ==================================================
    // AUTENTICAR USUÃRIO
    // ==================================================

    const user =
      await getAuthUser(
        req
      )

    if (!user) {
      return sendJson(
        res,
        401,
        {
          error:
            'Login necessario'
        }
      )
    }

    // ==================================================
    // VALIDAR AGENT
    // ==================================================

    if (!agentId) {
      return sendJson(
        res,
        400,
        {
          error:
            'Agent obrigatorio'
        }
      )
    }

    // ==================================================
    // CONFIRMAR QUE O AGENT PERTENCE AO TENANT
    // ==================================================

    const agentResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            machine_name,
            status,
            last_seen_at

          from agents

          where tenant_id = $1
            and id = $2

          limit 1
        `,
        [
          user.tenantId,
          agentId
        ]
      )

    const agent =
      agentResult
        .rows[0]

    if (!agent) {
      return sendJson(
        res,
        404,
        {
          error:
            'Agent nao encontrado'
        }
      )
    }

    // ==================================================
    // BUSCAR IMPRESSORAS DO AGENT
    // ==================================================

    const printerResult =
      await tenantQuery(
        user.tenantId,
        `
          select
            id,
            agent_id,
            printer_id,
            connection_key,
            protocol,
            connection_type,
            name,
            manufacturer,
            model,
            serial,
            ip,
            port,
            status,
            last_error,
            last_connection_error,
            last_operation_error,
            metadata,
            last_status,
            connected_at,
            disconnected_at,
            last_seen_at,
            created_at,
            updated_at

          from agent_printers

          where tenant_id = $1
            and agent_id = $2

          order by
            created_at desc
        `,
        [
          user.tenantId,
          agent.id
        ]
      )

    // ==================================================
    // FORMATAR RESPOSTA
    // ==================================================

    const printers =
      printerResult
        .rows
        .map(
          printer => ({
            id:
              String(
                printer.id
              ),

            agentId:
              String(
                printer.agent_id
              ),

            printerId:
              printer.printer_id
                ? String(
                    printer.printer_id
                  )
                : null,

            connectionKey:
              printer.connection_key,

            protocol:
              printer.protocol,

            connectionType:
              printer.connection_type,

            name:
              printer.name,

            manufacturer:
              printer.manufacturer,

            model:
              printer.model,

            serial:
              printer.serial,

            ip:
              printer.ip,

            port:
              printer.port,

            status:
              printer.status,

            lastError:
              printer.last_error ||
              null,

            lastConnectionError:
              printer
                .last_connection_error ||
              null,

            lastOperationError:
              printer
                .last_operation_error ||
              null,

            metadata:
              printer.metadata ||
              {},

            lastStatus:
              printer.last_status ||
              {},

            connectedAt:
              printer.connected_at,

            disconnectedAt:
              printer.disconnected_at,

            lastSeenAt:
              printer.last_seen_at,

            createdAt:
              printer.created_at,

            updatedAt:
              printer.updated_at
          })
        )

    // ==================================================
    // RETORNO
    // ==================================================

    return sendJson(
      res,
      200,
      {
        agent: {
          id:
            String(
              agent.id
            ),

          machineName:
            agent.machine_name,

          status:
            agent.status,

          lastSeenAt:
            agent.last_seen_at
        },

        printers
      }
    )
  }
