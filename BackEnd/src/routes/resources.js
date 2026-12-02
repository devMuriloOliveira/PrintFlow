import { getTenantData } from '../data.js'
import { hasDatabase, withTenant } from '../db/pool.js'
import { getTenantId } from '../config/tenant.js'
import { getAuthUser } from './auth.js'
import { readJsonBody, readRawBody } from '../http/body.js'
import { sendBuffer, sendJson } from '../http/response.js'
import { createProduct, listProducts } from '../repositories/productsRepository.js'
import { getOrdersSummary, listOrdersPage, listResource, loadAppData, normalizeOrdersPeriod } from '../repositories/appDataRepository.js'
import { buildDashboardSummary, getDashboardSummary, normalizeDashboardPeriod } from '../repositories/dashboardRepository.js'
import { listFinancialHistory } from '../repositories/financialHistoryRepository.js'
import { createFilamentMovement, listFilamentMovements, createProductMovement, createProductMovementWithClient, listProductMovements, listInventoryOverview } from '../repositories/inventoryRepository.js'
import { listPendingProductionMaterial, reconcilePendingProductionMaterial } from '../services/productionInventory.js'
import { fulfillSalesFulfillmentPlan, releaseSalesFulfillmentPlan } from '../services/salesFulfillment.js'
import { assertResourceBelongsToTenant, createExpenseInstallments, createResource, deleteResource, updateResource } from '../repositories/crudRepository.js'
import {
  resolvePrintFilePath,
  savePrintFileStream
} from '../services/printFileStorage.js'
import {
  applyPrintFileMetadataToProduct,
  extractPrintFileMetadata
} from '../services/printFileMetadata.js'
import {
  productImageMaxBytes,
  readProductImage,
  saveProductImage
} from '../services/productImageStorage.js'
import { buildExpenseInstallments, generateDueRecurringExpenses } from '../repositories/expensesRepository.js'
import { writeAuditEvent, writeOperationalNotification } from '../services/operationalEvents.js'

const readResource = (resource) => async (req) => {
  const tenantId = await getTenantId(req)
  return hasDatabase ? listResource(tenantId, resource) : getTenantData(tenantId)[resource]
}

const readOrdersPeriod = (url) => {
  if (['year', 'months'].some((key) => url.searchParams.getAll(key).length > 1) || url.searchParams.has('month')) throw new Error('Periodo de vendas invalido. Informe year e months uma unica vez.')
  return normalizeOrdersPeriod({ year: url.searchParams.get('year'), months: url.searchParams.get('months') })
}

const orderCalendarDate = (value) => {
  const raw = String(value || '')
  const local = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (local) return `${local[3]}-${local[2]}-${local[1]}`
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const timestamp = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`)
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString().slice(0, 10) : ''
}

const orderInPeriod = (order, period) => {
  if (!period) return true
  const date = orderCalendarDate(order.date)
  return Number(date.slice(0, 4)) === period.year && period.months.includes(Number(date.slice(5, 7)))
}

export const readRoutes = {
  '/api/dashboard-summary': async (req) => {
    const tenantId = await getTenantId(req)
    const url = new URL(req.url, 'http://localhost')
    if (['year', 'month', 'months'].some((key) => url.searchParams.getAll(key).length > 1) || (url.searchParams.has('month') && url.searchParams.has('months'))) throw new Error('Periodo do dashboard invalido. Informe ano e mes ou meses uma unica vez.')
    const period = normalizeDashboardPeriod({ year: url.searchParams.get('year'), month: url.searchParams.get('month'), months: url.searchParams.get('months') })
    return hasDatabase ? getDashboardSummary(tenantId, period) : buildDashboardSummary(getTenantData(tenantId), period)
  },
  '/api/orders/summary': async (req) => {
    const tenantId = await getTenantId(req)
    const period = readOrdersPeriod(new URL(req.url, 'http://localhost'))
    if (hasDatabase) return getOrdersSummary(tenantId, period || {})
    const orders = (getTenantData(tenantId).orders || []).filter((order) => orderInPeriod(order, period))
    const activeOrders = orders.filter((order) => order.status !== 'Cancelado')
    const cancelledOrders = orders.filter((order) => order.status === 'Cancelado')
    const byStatus = new Map()
    const byMarketplace = new Map()
    const daily = new Map()
    for (const order of orders) {
      const status = order.status || 'Sem status'
      byStatus.set(status, (byStatus.get(status) || 0) + 1)
      const key = period ? orderCalendarDate(order.date) : String(order.date || '').includes('/') ? String(order.date).split('/').reverse().join('-') : String(order.date || '').slice(0, 10)
      const row = daily.get(key) || { key, gross: 0, net: 0, profit: 0, orders: 0, cancelledGross: 0, cancelledOrders: 0 }
      if (status === 'Cancelado') { row.cancelledGross += Number(order.gross || 0); row.cancelledOrders += 1 }
      else {
        row.gross += Number(order.gross || 0); row.net += Number(order.net || 0); row.profit += Number(order.profit || 0); row.orders += 1
        const marketplace = order.marketplace || 'Sem marketplace'; byMarketplace.set(marketplace, (byMarketplace.get(marketplace) || 0) + Number(order.gross || 0))
      }
      daily.set(key, row)
    }
    const totals = activeOrders.reduce((acc, order) => {
      acc.orderCount += 1; acc.gross += Number(order.gross || 0); acc.net += Number(order.net || 0); acc.profit += Number(order.profit || 0); acc.fees += Number(order.fee || 0); acc.shipping += Number(order.shipping || 0)
      return acc
    }, { orderCount: 0, gross: 0, net: 0, profit: 0, fees: 0, shipping: 0 })
    return {
      ...totals,
      ticket: totals.orderCount ? totals.gross / totals.orderCount : 0,
      cancelledCount: cancelledOrders.length,
      cancelledGross: cancelledOrders.reduce((sum, order) => sum + Number(order.gross || 0), 0),
      byStatus: [...byStatus.entries()].map(([status, count]) => ({ status, count })),
      byMarketplace: [...byMarketplace.entries()].sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value })),
      daily: [...daily.values()].filter((item) => item.key).sort((a, b) => a.key.localeCompare(b.key)),
      options: { marketplaces: [...new Set(orders.map((order) => order.marketplace || 'Sem marketplace'))].sort(), products: [...new Set(orders.map((order) => order.product).filter(Boolean))].sort() }
    }
  },
  '/api/products': async (req) => {
    const tenantId = await getTenantId(req)
    return hasDatabase ? listProducts(tenantId) : getTenantData(tenantId).products
  },
  '/api/orders': async (req) => {
    const url = new URL(req.url, 'http://localhost')
    const period = readOrdersPeriod(url)
    const hasPaging = Boolean(period) || ['limit', 'offset', 'status', 'salesChannel', 'search', 'from', 'to', 'clientId'].some((key) => url.searchParams.has(key))
    const tenantId = await getTenantId(req)
    if (!hasPaging) return hasDatabase ? listResource(tenantId, 'orders') : getTenantData(tenantId).orders
    if (hasDatabase) return listOrdersPage(tenantId, {
      limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset'), status: url.searchParams.get('status'),
      salesChannel: url.searchParams.get('salesChannel'), search: url.searchParams.get('search'), from: url.searchParams.get('from'), to: url.searchParams.get('to')
      , clientId: url.searchParams.get('clientId'), ...(period || {})
    })
    const all = getTenantData(tenantId).orders || []
    const search = String(url.searchParams.get('search') || '').toLowerCase()
    const filtered = all.filter((order) => {
      const date = orderCalendarDate(order.date)
      return orderInPeriod(order, period)
        && (!url.searchParams.get('status') || String(order.status) === url.searchParams.get('status'))
        && (!url.searchParams.get('salesChannel') || String(order.salesChannel) === url.searchParams.get('salesChannel'))
        && (!url.searchParams.get('clientId') || String(order.clientId) === url.searchParams.get('clientId'))
        && (!url.searchParams.get('from') || date >= url.searchParams.get('from'))
        && (!url.searchParams.get('to') || (date && date <= url.searchParams.get('to')))
        && (!search || Object.values(order).join(' ').toLowerCase().includes(search))
    })
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 25)); const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
    return { items: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset }
  },
  '/api/expenses': readResource('expenses'),
  '/api/filaments': readResource('filaments'),
  '/api/printers': readResource('printers'),
  '/api/marketplaces': readResource('marketplaces'),
  '/api/clients': readResource('clients'),
  '/api/expense-segments': readResource('expenseSegments'),
  '/api/goals': readResource('goals'),
  '/api/settings': readResource('settings'),
  '/api/app-data': async (req) => {
    const tenantId = await getTenantId(req)
    if (!hasDatabase) return getTenantData(tenantId)
    const url = new URL(req.url, 'http://localhost')
    const rawResources = url.searchParams.get('resources')
    const requested = rawResources === null
      ? null
      : new Set(String(rawResources).split(',').map((resource) => resource.trim()).filter(Boolean))
    return loadAppData(tenantId, requested)
  },
  '/api/financial-history': async (req) => {
    const url = new URL(req.url, 'http://localhost')
    if (!hasDatabase) {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
      return { items: [], total: 0, limit, offset }
    }
    const tenantId = await getTenantId(req)
    return listFinancialHistory(tenantId, url.searchParams.get('resource'), url.searchParams.get('resourceId'), {
      from: url.searchParams.get('from'), to: url.searchParams.get('to'), search: url.searchParams.get('search'), limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset')
    })
  }
}

export const handleProductCreate = async (req, res) => {
  try {
    const product = await readJsonBody(req)

    if (!product.name || !product.sku) {
      return sendJson(res, 400, { error: 'Nome e SKU sao obrigatorios' })
    }

    if (hasDatabase) {
      const created = await createProduct(await getTenantId(req), product, await auditActor(req))
      return sendJson(res, 201, created)
    }

    const tenantData = getTenantData(await getTenantId(req))
    tenantData.products.unshift({ ...product, thumb: product.thumb || 'vase' })
    return sendJson(res, 201, tenantData.products[0])
  } catch (error) {
    return sendJson(res, 400, { error: error.message || 'JSON invalido' })
  }
}

const validResources = new Set(['products', 'orders', 'printJobs', 'expenses', 'filaments', 'printers', 'marketplaces', 'clients', 'goals'])
const localId = () => String(Date.now() + Math.floor(Math.random() * 1000))
const itemMatchesId = (item, id) => String(item.dbId || item.id) === String(id)
const auditActor = async (req) => {
  const user = await getAuthUser(req)
  return user ? { actorId: user.id, actorType: 'user', actor: user } : null
}

const createLocalResource = (tenantId, resource, payload) => {
  const tenantData = getTenantData(tenantId)
  const list = tenantData[resource]
  if (!Array.isArray(list)) return []

  const id = payload.dbId || payload.id || localId()
  const existingIndex = list.findIndex((item) => item.dbId === id || item.id === id)
  const item = { ...payload, dbId: id, id: payload.id || id }
  if (existingIndex >= 0) list.splice(existingIndex, 1, { ...list[existingIndex], ...item })
  else list.unshift(item)
  return list
}

const updateLocalResource = (tenantId, resource, id, payload) => {
  const tenantData = getTenantData(tenantId)
  const list = tenantData[resource]
  if (!Array.isArray(list)) return []

  const index = list.findIndex((item) => item.dbId === id || item.id === id)
  if (index < 0) throw new Error('Registro nao encontrado')
  list.splice(index, 1, { ...list[index], ...payload, dbId: list[index].dbId || id })
  return list
}

const deleteLocalResource = (tenantId, resource, id) => {
  const tenantData = getTenantData(tenantId)
  const list = tenantData[resource]
  if (!Array.isArray(list)) return []

  const index = list.findIndex((item) => item.dbId === id || item.id === id)
  if (index < 0) throw new Error('Registro nao encontrado')
  list.splice(index, 1)
  return list
}

export const handleProductPrintFileUpload = async (req, res, productId, url) => {
  try {
    const tenantId = await getTenantId(req)
    const rawFileName = String(req.headers['x-printflow-file-name'] || url.searchParams.get('fileName') || '').trim()
    const fileName = decodeURIComponent(rawFileName)
    const format = String(req.headers['x-printflow-file-format'] || url.searchParams.get('format') || '').trim()

    if (!fileName) {
      return sendJson(res, 400, { error: 'Nome do arquivo obrigatorio' })
    }

    if (hasDatabase) {
      try {
        await assertResourceBelongsToTenant(tenantId, 'products', productId)
      } catch {
        return sendJson(res, 404, { error: 'Registro nao encontrado' })
      }

      const stored = await savePrintFileStream({
        tenantId,
        productId,
        fileName,
        format,
        stream: req
      })

      const current = await listProducts(tenantId)
      const product = current.find((item) => String(item.id) === String(productId))
      if (!product) return sendJson(res, 404, { error: 'Registro nao encontrado' })

      const metadataFilePath = resolvePrintFilePath(stored.storageKey)
      const metadata = await extractPrintFileMetadata({
        filePath: metadataFilePath,
        format: stored.format
      })

      const productWithFile = {
        ...product,
        printFileName: stored.fileName,
        printFileFormat: stored.format,
        printFileHash: stored.hash,
        printFileSizeBytes: stored.sizeBytes,
        printFileStorageKey: stored.storageKey,
        validationStatus: 'needs_validation',
        validationMessage: metadata.message || 'Arquivo enviado. Confira dimensoes, material e perfil antes de validar.'
      }

      const updated = await updateResource(tenantId, 'products', productId, applyPrintFileMetadataToProduct(productWithFile, metadata), {
        ...(await auditActor(req)),
        action: 'products.print_file_uploaded',
        details: { format: stored.format, sizeBytes: stored.sizeBytes }
      })

      const savedProduct = Array.isArray(updated)
        ? updated.find((item) => String(item.id) === String(productId))
        : null

      return sendJson(res, 200, {
        file: stored,
        product: savedProduct || null
      })
    }

    const tenantData = getTenantData(tenantId)
    const product = tenantData.products.find((item) => String(item.id) === String(productId))
    if (!product) return sendJson(res, 404, { error: 'Registro nao encontrado' })

    const stored = await savePrintFileStream({
      tenantId,
      productId,
      fileName,
      format,
      stream: req
    })

    const metadataFilePath = resolvePrintFilePath(stored.storageKey)
    const metadata = await extractPrintFileMetadata({
      filePath: metadataFilePath,
      format: stored.format
    })

    Object.assign(product, applyPrintFileMetadataToProduct({
      ...product,
      printFileName: stored.fileName,
      printFileFormat: stored.format,
      printFileHash: stored.hash,
      printFileSizeBytes: stored.sizeBytes,
      printFileStorageKey: stored.storageKey,
      validationStatus: 'needs_validation',
      validationMessage: metadata.message || 'Arquivo enviado. Confira dimensoes, material e perfil antes de validar.'
    }, metadata))

    return sendJson(res, 200, {
      file: stored,
      product
    })
  } catch (error) {
    return sendJson(res, 400, { error: error.message || 'Nao foi possivel enviar o arquivo' })
  }
}

const findTenantProduct = async (tenantId, productId) => {
  if (hasDatabase) {
    await assertResourceBelongsToTenant(tenantId, 'products', productId)
    return (await listProducts(tenantId)).find((item) => String(item.id) === String(productId)) || null
  }
  return getTenantData(tenantId).products.find((item) => String(item.id) === String(productId)) || null
}

export const handleProductImageUpload = async (req, res, productId) => {
  try {
    const tenantId = await getTenantId(req)
    const product = await findTenantProduct(tenantId, productId)
    if (!product) return sendJson(res, 404, { error: 'Registro nao encontrado' })

    const body = await readRawBody(req, productImageMaxBytes)
    const stored = await saveProductImage({ tenantId, productId, body })

    if (hasDatabase) {
      const list = await updateResource(tenantId, 'products', productId, { thumb: stored.marker }, {
        ...(await auditActor(req)),
        action: 'products.image_uploaded',
        details: { mimeType: stored.mimeType, sizeBytes: stored.sizeBytes }
      })
      return sendJson(res, 200, {
        product: list.find((item) => String(item.id) === String(productId)) || null
      })
    }

    product.thumb = stored.marker
    return sendJson(res, 200, { product })
  } catch (error) {
    const notFound = error.message === 'Registro nao encontrado'
    return sendJson(res, notFound ? 404 : 400, { error: notFound ? error.message : (error.message || 'Nao foi possivel enviar a imagem') })
  }
}

export const handleProductImageRead = async (req, res, productId) => {
  try {
    const tenantId = await getTenantId(req)
    const product = await findTenantProduct(tenantId, productId)
    if (!product) return sendJson(res, 404, { error: 'Registro nao encontrado' })
    const image = await readProductImage({ tenantId, productId, marker: product.thumb })
    return sendBuffer(res, 200, image.body, {
      'Content-Type': image.mimeType,
      'Cache-Control': 'private, max-age=300'
    })
  } catch {
    return sendJson(res, 404, { error: 'Imagem nao encontrada' })
  }
}

export const handleResourceRead = async (req, res, resource, id) => {
  if (!validResources.has(resource)) return sendJson(res, 404, { error: 'Recurso nao encontrado' })

  const tenantId = await getTenantId(req)
  if (hasDatabase) {
    try {
      await assertResourceBelongsToTenant(tenantId, resource, id)
    } catch {
      return sendJson(res, 404, { error: 'Registro nao encontrado' })
    }
  }

  const list = hasDatabase ? await listResource(tenantId, resource) : getTenantData(tenantId)[resource]
  const item = Array.isArray(list) ? list.find((entry) => itemMatchesId(entry, id)) : null

  if (!item) return sendJson(res, 404, { error: 'Registro nao encontrado' })

  return sendJson(res, 200, item)
}

export const handleResourceCreate = async (req, res, resource) => {
  if (!validResources.has(resource)) return sendJson(res, 404, { error: 'Recurso nao encontrado' })
  const payload = await readJsonBody(req)
  if (resource === 'orders') {
    const status = String(payload.status || 'Novo')
    const isManualHistoricalSale = payload.salesChannel === 'direct' && /^MANUAL-/.test(String(payload.id || ''))
    if (status !== 'Novo' && !(isManualHistoricalSale && status === 'Entregue')) {
      return sendJson(res, 400, { error: 'Novos pedidos operacionais devem iniciar em Novo.' })
    }
  }
  const tenantId = await getTenantId(req)
  const list = hasDatabase ? await createResource(tenantId, resource, payload, await auditActor(req)) : createLocalResource(tenantId, resource, payload)
  return sendJson(res, 201, list)
}

export const handleResourceUpdate = async (req, res, resource, id) => {
  if (!validResources.has(resource)) return sendJson(res, 404, { error: 'Recurso nao encontrado' })
  const payload = await readJsonBody(req)
  const tenantId = await getTenantId(req)
  if (resource === 'orders' && Object.prototype.hasOwnProperty.call(payload, 'status')) {
    const orders = hasDatabase ? await listResource(tenantId, 'orders') : getTenantData(tenantId).orders
    const current = orders.find((item) => itemMatchesId(item, id))
    if (!current) return sendJson(res, 404, { error: 'Registro nao encontrado' })
    if (String(payload.status || 'Novo') !== String(current.status || 'Novo')) {
      return sendJson(res, 400, { error: 'Altere a etapa do pedido pelo acompanhamento operacional.' })
    }
  }
  const list = hasDatabase ? await updateResource(tenantId, resource, id, payload, await auditActor(req)) : updateLocalResource(tenantId, resource, id, payload)
  return sendJson(res, 200, list)
}

export const handleResourceDelete = async (req, res, resource, id) => {
  if (!validResources.has(resource)) return sendJson(res, 404, { error: 'Recurso nao encontrado' })
  const tenantId = await getTenantId(req)
  const list = hasDatabase ? await deleteResource(tenantId, resource, id, await auditActor(req)) : deleteLocalResource(tenantId, resource, id)
  return sendJson(res, 200, list)
}

export const handleRecurringExpensesGenerate = async (req, res) => {
  if (!hasDatabase) return sendJson(res, 501, { error: 'Recorrencias exigem banco de dados.' })
  const tenantId = await getTenantId(req)
  const generated = await generateDueRecurringExpenses(tenantId)
  return sendJson(res, 200, { generated: generated.length, expenses: await listResource(tenantId, 'expenses') })
}

export const handleExpenseInstallmentsCreate = async (req, res) => {
  let expense
  let installmentCount
  let installments
  let tenantId
  try {
    const payload = await readJsonBody(req)
    installmentCount = payload.installmentCount
    expense = { ...payload }
    delete expense.installmentCount
    installments = buildExpenseInstallments(expense, installmentCount)
    tenantId = await getTenantId(req)
  } catch (error) {
    return sendJson(res, 400, { error: error.message || 'Nao foi possivel criar as parcelas.' })
  }

  const list = hasDatabase
    ? await createExpenseInstallments(tenantId, expense, installmentCount, await auditActor(req))
    : (() => {
        const tenantData = getTenantData(tenantId)
        for (const installment of installments) createLocalResource(tenantId, 'expenses', installment)
        return tenantData.expenses
      })()
  return sendJson(res, 201, list)
}

export const handleFilamentMovements = async (req, res, filamentId) => {
  const tenantId = await getTenantId(req)
  if (req.method === 'GET') return sendJson(res, 200, await listFilamentMovements(tenantId, filamentId))
  if (req.method === 'POST') return sendJson(res, 201, await createFilamentMovement(tenantId, filamentId, await readJsonBody(req), await auditActor(req)))
  return sendJson(res, 405, { error: 'Metodo nao permitido' })
}

export const handleInventoryOverview = async (req, res) => {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Metodo nao permitido' })
  const url = new URL(req.url, 'http://localhost')
  return sendJson(res, 200, await listInventoryOverview(await getTenantId(req), {
    from: url.searchParams.get('from'), to: url.searchParams.get('to'), resource: url.searchParams.get('resource'),
    type: url.searchParams.get('type'), search: url.searchParams.get('search'), limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset')
  }))
}

export const handleProductInventoryMovements = async (req, res, productId) => {
  const tenantId = await getTenantId(req)
  if (req.method === 'GET') return sendJson(res, 200, await listProductMovements(tenantId, productId))
  if (req.method === 'POST') return sendJson(res, 201, await createProductMovement(tenantId, productId, await readJsonBody(req), await auditActor(req)))
  return sendJson(res, 405, { error: 'Metodo nao permitido' })
}

export const handlePendingProductionMaterial = async (req, res) => {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Metodo nao permitido' })
  if (!hasDatabase) return sendJson(res, 200, [])
  const tenantId = await getTenantId(req)
  return withTenant(tenantId, async (client) =>
    sendJson(res, 200, await listPendingProductionMaterial({ client, tenantId }))
  )
}

export const handlePendingProductionMaterialReconcile = async (req, res, printJobId) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Metodo nao permitido' })
  const tenantId = await getTenantId(req)
  const audit = await auditActor(req)
  if (!hasDatabase) return sendJson(res, 409, { error: 'A reconciliacao requer o banco de dados configurado.' })
  const result = await withTenant(tenantId, async (client) => {
    const reconciled = await reconcilePendingProductionMaterial({ client, tenantId, printJobId, audit })
    if (reconciled.reconciled === false || reconciled.consumed === false) return reconciled
    await writeAuditEvent(tenantId, {
      action: 'inventory.production_reconciled', actorType: audit.actorType, actorId: audit.actorId,
      entityType: 'print_job', entityId: String(printJobId),
      details: { movementId: reconciled.movement?.id || null }
    }, client)
    return { reconciled: true, movement: reconciled.movement }
  })
  if (!result.reconciled) return sendJson(res, 404, { error: 'Nenhum consumo pendente foi encontrado para esta impressao.' })
  return sendJson(res, 200, result)
}

const orderStages = ['Novo', 'Producao', 'Impresso', 'Embalando', 'Enviado', 'Entregue']

const orderStageError = (currentStatus, nextStatus, trackingCode) => {
  if (nextStatus === 'Cancelado') return ['Novo', 'Producao', 'Impresso', 'Embalando'].includes(String(currentStatus || '')) ? '' : 'Pedido enviado ou entregue nao pode ser cancelado por esta acao.'
  const currentIndex = orderStages.indexOf(String(currentStatus || 'Novo'))
  const nextIndex = orderStages.indexOf(String(nextStatus || ''))
  if (currentIndex < 0 || nextIndex < 0 || nextIndex !== currentIndex + 1) {
    return 'O pedido deve avancar uma etapa por vez.'
  }
  if (nextStatus === 'Enviado' && !trackingCode) return 'Informe o codigo de rastreio antes de enviar.'
  return ''
}

export const fulfillShippedOrderInventory = async (client, tenantId, order, audit) => {
  if (!order.product_id) return { skipped: true, reason: 'missing_product' }

  const existing = await client.query(
    `select id, inventory_movement_id
       from order_inventory_fulfillments
      where tenant_id = $1 and order_id = $2
      for update`,
    [tenantId, order.id]
  )
  if (existing.rowCount) return { alreadyFulfilled: true, movementId: String(existing.rows[0].inventory_movement_id) }

  const quantity = Number(order.quantity || 0)
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error('O pedido possui uma quantidade invalida para baixa de estoque.')

  const planned = await fulfillSalesFulfillmentPlan({ client, tenantId, orderId: order.id, audit })
  if (planned) {
    if (planned.alreadyFulfilled) return { alreadyFulfilled: true }
    await client.query(
      `insert into order_inventory_fulfillments (tenant_id, order_id, product_id, inventory_movement_id, quantity)
       values ($1, $2, $3, $4, $5)`,
      [tenantId, order.id, order.product_id, planned.movementId, planned.quantity]
    )
    return { movementId: planned.movementId, quantity: planned.quantity }
  }

  const movement = await createProductMovementWithClient(client, tenantId, order.product_id, {
    type: 'out',
    quantity,
    reason: `Expedicao automatica do pedido #${order.id}`
  }, audit)

  await client.query(
    `insert into order_inventory_fulfillments (tenant_id, order_id, product_id, inventory_movement_id, quantity)
     values ($1, $2, $3, $4, $5)`,
    [tenantId, order.id, order.product_id, movement.id, quantity]
  )

  return { movementId: movement.id, quantity }
}

const stageOrder = async (tenantId, orderId, payload, audit) => {
  const nextStatus = String(payload?.status || '').trim()
  const trackingCode = String(payload?.trackingCode || '').trim().slice(0, 180)

  return withTenant(tenantId, async (client) => {
    const current = await client.query(
      `select id, status, delivery_tracking_code, product_name, product_id, quantity
         from orders where tenant_id = $1 and id = $2 for update`,
      [tenantId, orderId]
    )
    if (!current.rowCount) return { error: 'Registro nao encontrado', status: 404 }

    const order = current.rows[0]
    const error = orderStageError(order.status, nextStatus, trackingCode || order.delivery_tracking_code)
    if (error) return { error, status: 400 }

    const inventoryFulfillment = nextStatus === 'Enviado'
      ? await fulfillShippedOrderInventory(client, tenantId, order, audit)
      : null
    const inventoryRelease = nextStatus === 'Cancelado'
      ? await releaseSalesFulfillmentPlan({ client, tenantId, sourceType: 'order', sourceId: order.id })
      : null

    const updated = await client.query(
      `update orders
          set status = $3,
              delivery_tracking_code = case when $3 = 'Enviado' then $4 else delivery_tracking_code end,
              packed_at = case when $3 = 'Embalando' then coalesce(packed_at, now()) else packed_at end,
              shipped_at = case when $3 = 'Enviado' then coalesce(shipped_at, now()) else shipped_at end,
              delivered_at = case when $3 = 'Entregue' then coalesce(delivered_at, now()) else delivered_at end
        where tenant_id = $1 and id = $2
        returning id, status, delivery_tracking_code, packed_at, shipped_at, delivered_at`,
      [tenantId, orderId, nextStatus, trackingCode]
    )
    const saved = updated.rows[0]

    await writeAuditEvent(tenantId, {
      action: 'orders.stage_advanced', actorType: audit.actorType, actorId: audit.actorId,
      entityType: 'orders', entityId: String(orderId),
      details: { fromStatus: order.status, toStatus: nextStatus }
    }, client)

    if (nextStatus === 'Embalando' || nextStatus === 'Entregue') {
      await writeOperationalNotification(tenantId, {
        type: `order.${nextStatus.toLowerCase()}`,
        severity: 'success',
        title: nextStatus === 'Embalando' ? 'Pedido pronto para envio' : 'Pedido entregue',
        message: order.product_name ? `Pedido de ${order.product_name} atualizado para ${nextStatus}.` : `Pedido atualizado para ${nextStatus}.`,
        entityType: 'orders', entityId: String(orderId),
        dedupeKey: `order-stage:${orderId}:${nextStatus}`
      }, client)
    }

    if (nextStatus === 'Enviado' && inventoryFulfillment?.skipped) {
      await writeOperationalNotification(tenantId, {
        type: 'inventory.order_without_product',
        severity: 'warning',
        title: 'Pedido enviado sem baixa de estoque',
        message: order.product_name
          ? `O pedido de ${order.product_name} nao possui um produto interno vinculado. Vincule-o para automatizar as proximas baixas.`
          : 'Este pedido nao possui um produto interno vinculado. Vincule-o para automatizar as proximas baixas.',
        entityType: 'orders', entityId: String(orderId),
        dedupeKey: `inventory-order-without-product:${orderId}`
      }, client)
    }

    return { order: { id: String(saved.id), status: saved.status, trackingCode: saved.delivery_tracking_code, packedAt: saved.packed_at, shippedAt: saved.shipped_at, deliveredAt: saved.delivered_at }, inventoryFulfillment, inventoryRelease }
  })
}

export const handleOrderStageAdvance = async (req, res, orderId) => {
  const tenantId = await getTenantId(req)
  const user = await getAuthUser(req)
  if (!user) return sendJson(res, 401, { error: 'Login necessario' })
  const payload = await readJsonBody(req)

  if (!hasDatabase) {
    const order = getTenantData(tenantId).orders.find((item) => itemMatchesId(item, orderId))
    if (!order) return sendJson(res, 404, { error: 'Registro nao encontrado' })
    const nextStatus = String(payload?.status || '').trim()
    const trackingCode = String(payload?.trackingCode || '').trim().slice(0, 180)
    const error = orderStageError(order.status, nextStatus, trackingCode || order.trackingCode)
    if (error) return sendJson(res, 400, { error })
    const now = new Date().toISOString()
    order.status = nextStatus
    if (nextStatus === 'Enviado') { order.trackingCode = trackingCode; order.shippedAt ||= now }
    if (nextStatus === 'Embalando') order.packedAt ||= now
    if (nextStatus === 'Entregue') order.deliveredAt ||= now
    return sendJson(res, 200, { order })
  }

  const result = await stageOrder(tenantId, orderId, payload, { actorType: 'user', actorId: user.id })
  if (result.error) return sendJson(res, result.status, { error: result.error })
  return sendJson(res, 200, result)
}
