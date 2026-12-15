import {
  discoverPrintersWithDiagnostics
} from '../discovery/scanner.js'

import {
  connectPrinter,
  disconnectPrinter,
  getPrinterStatus,
  hasActiveConnection,
  startPrinterJob,
  pausePrinter,
  resumePrinter,
  cancelPrinter
} from '../printers/printerManager.js'

import {
  createFileManager
} from '../files/fileManager.js'

import {
  loadPrinterCredentials,
  savePrinterCredentials
} from '../storage/printerCredentials.js'

import { prepareProductionJobSlicing } from '../slicing/prepareProductionJob.js'
import { recordOperationalMetric } from '../runtime/operationalMetrics.js'

const allowedPrintFormatsByProtocol = {
  bambu:
    new Set(['3mf', 'gcode', 'bgcode']),
  marlin:
    new Set(['gcode']),
  octoprint:
    new Set(['gcode']),
  moonraker:
    new Set(['gcode']),
  prusalink:
    new Set(['gcode', 'bgcode'])
}

const normalizeText = (
  value
) =>
  String(value || '')
    .trim()
    .toLowerCase()

const assertPrintFileFormat = (
  printer,
  job
) => {
  const protocol =
    normalizeText(
      printer?.protocol
    )

  const format =
    normalizeText(
      job?.printFile
        ?.format
    )

  const allowed =
    allowedPrintFormatsByProtocol[
      protocol
    ]

  if (
    allowed &&
    !allowed.has(
      format
    )
  ) {
    throw new Error(
      `Formato ${format.toUpperCase()} nao suportado para ${protocol}.`
    )
  }
}

const assertBambuPrintArtifact = (printer, job) => {
  if (normalizeText(printer?.protocol) !== 'bambu') return
  const format = normalizeText(job?.printFile?.format)
  if (format === '3mf' && !job?.printFile?.slicingArtifactStorageKey && !job?.slicingArtifactStorageKey) {
    throw new Error('Arquivo 3MF ainda nao foi fatiado. Prepare o G-code antes de iniciar na Bambu.')
  }
}

const getOptionsWithStoredCredentials =
  async (
    printer,
    options = {}
  ) => {
    const stored =
      await loadPrinterCredentials(
        printer
      )

    return {
      ...stored,
      ...options
    }
  }

const ensurePrinterConnection =
  async (
    printer,
    operations
  ) => {
    if (
      hasActiveConnection(
        printer
      )
    ) {
      return {
        reconnected:
          false
      }
    }

    const startedAt = Date.now()
    let failed = false
    try {
      const options = await loadPrinterCredentials(printer)
      const connection = await connectPrinter(printer, options)
      return {
        reconnected:
          true,
        connection
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      recordOperationalMetric({
        operations,
        category: 'printer_reconnection',
        key: printer?.protocol || 'unknown',
        durationMs: Date.now() - startedAt,
        failed
      })
    }
  }

// ======================================================
// HANDLER PRINCIPAL
// ======================================================

export const handleCommand = async (
  command,
  context = {}
) => {
  console.log('')
  console.log(
    '================================='
  )
  console.log(
    '        COMANDO RECEBIDO'
  )
  console.log(
    '================================='
  )

  console.log(
    `ID: ${command.id}`
  )

  console.log(
    `Tipo: ${command.type}`
  )

  // ====================================================
  // DESCOBRIR IMPRESSORAS
  // ====================================================

  if (
    command.type ===
    'discover_printers'
  ) {
    const startedAt = Date.now()
    let failed = false
    try {
      const timeoutMs = Number(process.env.PRINTFLOW_AGENT_DISCOVERY_TIMEOUT_MS || 120_000)
      const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 1_000 && timeoutMs <= 600_000
        ? timeoutMs
        : 120_000
      const signal = context.signal
        ? AbortSignal.any([context.signal, AbortSignal.timeout(boundedTimeoutMs)])
        : AbortSignal.timeout(boundedTimeoutMs)
      const discovery = await discoverPrintersWithDiagnostics({
        signal,
        onPrinterDiscovered: context.onDiscoveryProgress
      })
      return {
        success: true,
        printers:
          discovery.printers,
        diagnostics:
          discovery.diagnostics
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      recordOperationalMetric({
        operations: context.operations,
        category: 'discovery',
        key: 'network',
        durationMs: Date.now() - startedAt,
        failed
      })
    }
  }

  // ====================================================
  // CONECTAR IMPRESSORA
  // ====================================================

  if (
    command.type ===
    'connect_printer'
  ) {
    const printer =
      command.payload?.printer

    const commandOptions =
      command.payload?.options ||
      {}

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    if (
      !printer.protocol
    ) {
      return {
        success: false,
        error:
          'Protocolo da impressora nao informado.'
      }
    }

    try {
      console.log('')
      console.log(
        'Iniciando conexao com impressora...'
      )

      console.log(
        `[Printer] Protocolo: ${printer.protocol}`
      )

      if (
        printer.ip
      ) {
        console.log(
          `[Printer] IP: ${printer.ip}`
        )
      }

      if (
        printer.port &&
        printer.connectionType ===
          'usb'
      ) {
        console.log(
          `[Printer] Porta USB: ${printer.port}`
        )
      }

      const options =
        await getOptionsWithStoredCredentials(
          printer,
          commandOptions
        )

      const startedAt = Date.now()
      let connection
      try {
        connection = await connectPrinter(printer, options)
      } finally {
        recordOperationalMetric({
          operations: context.operations,
          category: 'printer_connection',
          key: printer.protocol,
          durationMs: Date.now() - startedAt,
          failed: !connection
        })
      }

      await savePrinterCredentials(
        printer,
        options
      )

      console.log('')
      console.log(
        'Impressora conectada pelo adapter.'
      )

      return {
        success: true,

        printer: {
          protocol:
            printer.protocol,

          connectionType:
            printer.connectionType ||
            null,

          name:
            printer.name ||
            null,

          manufacturer:
            printer.manufacturer ||
            null,

          model:
            printer.model ||
            null,

          software:
            printer.software ||
            null,

          ip:
            printer.ip ||
            null,

          port:
            printer.port ||
            null,

          baudRate:
            printer.baudRate ||
            connection?.baudRate ||
            null,

          serial:
            printer.serial ||
            null,

          firmware:
            printer.firmware ||
            connection?.firmware ||
            null,

          mock:
            printer.mock ===
            true
        },

        connection: {
          connected:
            connection?.connected ===
            true,

          protocol:
            connection?.protocol ||
            printer.protocol,

          reused:
            connection?.reused ===
            true,

          key:
            connection?.key ||
            null,

          capabilities:
            connection?.capabilities ||
            {}
        }
      }
    } catch (error) {
      console.log('')
      console.log(
        'Nao foi possivel conectar a impressora.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao conectar a impressora.'
      }
    }
  }

  // ====================================================
  // DESCONECTAR IMPRESSORA
  // ====================================================

  if (
    command.type ===
    'disconnect_printer'
  ) {
    const printer =
      command.payload?.printer

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Desconectando impressora...'
      )

      const result =
        await disconnectPrinter(
          printer
        )

      console.log(
        'Impressora desconectada.'
      )

      return {
        success: true,
        result
      }
    } catch (error) {
      console.log(
        'Nao foi possivel desconectar.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao desconectar impressora.'
      }
    }
  }

  // ====================================================
  // PREPARAR G-CODE LOCALMENTE
  // ====================================================

  if (command.type === 'slice_print_job') {
    const printer = command.payload?.printer
    const job = command.payload?.job || {}
    if (!printer) return { success: false, error: 'Dados da impressora nao foram enviados.' }

    try {
      const fileManager = createFileManager({ apiUrl: context.apiUrl, credentials: context.credentials })
      const result = await prepareProductionJobSlicing({
        job,
        printer,
        apiUrl: context.apiUrl,
        credentials: context.credentials,
        fileManager,
        executablePath: context.orcaSlicerPath || process.env.PRINTFLOW_ORCA_SLICER_PATH,
        upload: context.uploadSlicedPrintArtifact
      })
      return result
    } catch (error) {
      return { success: false, error: error.message || 'Falha ao preparar o G-code.' }
    }
  }

  // ====================================================
  // INICIAR IMPRESSAO
  // ====================================================

  if (
    command.type ===
    'start_print'
  ) {
    const printer =
      command.payload?.printer

    let job =
      command.payload?.job ||
      {}

    if (
      printer &&
      (
        job.validationStatus !==
          'validated' ||
        !job.printFile
          ?.name ||
        !job.printFile
          ?.format
      )
    ) {
      return {
        success: false,
        error:
          'Receita de impressao nao validada para envio ao Agent.'
      }
    }

    if (
      printer &&
      !printer.mock &&
      !job.printFile
        ?.storageKey
    ) {
      return {
        success: false,
        error:
          'Arquivo de impressao nao foi disponibilizado para download.'
      }
    }

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Iniciando impressao...'
      )

      assertPrintFileFormat(
        printer,
        job
      )

      assertBambuPrintArtifact(
        printer,
        job
      )

      await ensurePrinterConnection(printer, context.operations)

      let pinnedFilePath =
        null
      const printJobId = String(
        command.payload?.printJobId || job.id || ''
      ).trim()

      const fileManager =
        createFileManager({
          apiUrl:
            context.apiUrl,
          credentials:
            context.credentials
        })

      if (
        job.printFile
          ?.storageKey
      ) {
        if (
          !context.apiUrl ||
          !context.credentials
        ) {
          throw new Error(
            'Contexto do Agent ausente para baixar o arquivo.'
          )
        }

        const cachedFile =
          await fileManager.ensureCached(
            {
              ...job.printFile,
              printJobId
            }
          )

        job = {
          ...job,
          printFile:
            cachedFile
        }

        await fileManager.pin(
          cachedFile.localPath,
          { printJobId, printer }
        )
        pinnedFilePath =
          cachedFile.localPath

        console.log(
          `[PrintFile] Arquivo pronto: ${cachedFile.localPath}`
        )
      }

      let result
      let keepPinnedForMonitor = false
      let octoPrintUploadAttempted = false

      try {
        result =
          await startPrinterJob(
            printer,
            job,
            printer.protocol === 'octoprint' ? { onDispatch: () => { octoPrintUploadAttempted = true } } : undefined
          )
      } catch (error) {
        if (printer.protocol !== 'octoprint' || error?.code !== 'printer_operation_timeout' || !octoPrintUploadAttempted) throw error
        result = { success: true, uploaded: false, started: false, startConfirmation: 'unconfirmed', file: job.printFile?.name }
      } finally {
        keepPinnedForMonitor = result?.background === true || result?.startConfirmation === 'unconfirmed'
        if (!keepPinnedForMonitor) {
          await fileManager.unpin(
            pinnedFilePath
          )
        }
      }

      console.log(
        result?.startConfirmation === 'unconfirmed' ? 'Inicio da impressao aguardando confirmacao.' : 'Impressao iniciada.'
      )

      return {
        success: true,
        result
      }
    } catch (error) {
      console.log(
        'Nao foi possivel iniciar a impressao.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao iniciar impressao.'
      }
    }
  }

  // ====================================================
  // STATUS
  // ====================================================

  if (
    command.type ===
    'printer_status'
  ) {
    const printer =
      command.payload?.printer

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Consultando status da impressora...'
      )

      await ensurePrinterConnection(printer, context.operations)

      const status =
        await getPrinterStatus(
          printer
        )

      console.log('')
      console.log(
        'Status recebido.'
      )

      return {
        success: true,
        status
      }
    } catch (error) {
      console.log('')
      console.log(
        'Nao foi possivel consultar o status.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao consultar status da impressora.'
      }
    }
  }


  // ====================================================
  // PAUSAR IMPRESSAO
  // ====================================================

  if (
    command.type ===
    'printer_pause'
  ) {
    const printer =
      command.payload?.printer

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Pausando impressao...'
      )

      await ensurePrinterConnection(printer, context.operations)

      const result =
        await pausePrinter(
          printer
        )

      console.log(
        'Comando de pausa enviado.'
      )

      return {
        success: true,
        result
      }
    } catch (error) {
      console.log(
        'Nao foi possivel pausar.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao pausar impressao.'
      }
    }
  }

  // ====================================================
  // RETOMAR IMPRESSAO
  // ====================================================

  if (
    command.type ===
    'printer_resume'
  ) {
    const printer =
      command.payload?.printer

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Retomando impressao...'
      )

      await ensurePrinterConnection(printer, context.operations)

      const result =
        await resumePrinter(
          printer
        )

      console.log(
        'Comando de retomada enviado.'
      )

      return {
        success: true,
        result
      }
    } catch (error) {
      console.log(
        'Nao foi possivel retomar.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao retomar impressao.'
      }
    }
  }

  // ====================================================
  // CANCELAR IMPRESSAO
  // ====================================================

  if (
    command.type ===
    'printer_cancel'
  ) {
    const printer =
      command.payload?.printer

    if (!printer) {
      return {
        success: false,
        error:
          'Dados da impressora nao foram enviados.'
      }
    }

    try {
      console.log('')
      console.log(
        'Cancelando impressao...'
      )

      await ensurePrinterConnection(printer, context.operations)

      const result =
        await cancelPrinter(
          printer
        )

      console.log(
        'Comando de cancelamento enviado.'
      )

      return {
        success: true,
        result
      }
    } catch (error) {
      console.log(
        'Nao foi possivel cancelar.'
      )

      console.log(
        'Erro:',
        error.message
      )

      return {
        success: false,

        error:
          error.message ||
          'Falha ao cancelar impressao.'
      }
    }
  }

  // ====================================================
  // COMANDO DESCONHECIDO
  // ====================================================

  return {
    success: false,
    error:
      'Comando desconhecido'
  }
}
