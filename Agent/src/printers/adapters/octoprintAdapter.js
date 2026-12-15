import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import FormData from 'form-data'

const printerRequest = (method, ...args) => {
  const optionsIndex = method === 'get' || method === 'delete' ? 1 : 2
  args[optionsIndex] = { ...(args[optionsIndex] || {}), maxRedirects: 0 }
  return axios[method](...args)
}

const buildBaseUrl = (
  printer
) =>
  `http://${printer.ip}:${printer.port || 80}`

const headers = (
  connection
) => ({
  'X-Api-Key':
    connection.apiKey
})

const requireConnection = (
  connection
) => {
  if (
    !connection?.connected
  ) {
    throw new Error(
      'OctoPrint nao esta conectado.'
    )
  }
}

const getPrintFile = (
  job
) => {
  const localPath =
    job?.printFile
      ?.localPath

  if (
    !localPath
  ) {
    throw new Error(
      'Arquivo local nao encontrado para envio ao OctoPrint.'
    )
  }

  return {
    localPath,
    name:
      job?.printFile
        ?.name ||
      path.basename(
        localPath
      )
  }
}

const normalizeStatus = (
  payload,
  printer
) => {
  const printerState =
    payload?.state ||
    {}

  const temperatures =
    payload?.temperature ||
    {}

  return {
    connected:
      true,
    protocol:
      'octoprint',
    manufacturer:
      printer?.manufacturer ||
      null,
    name:
      printer?.name ||
      'OctoPrint',
    ip:
      printer?.ip,
    port:
      printer?.port,
    state:
      (typeof printerState === 'string' ? printerState : printerState.text) ||
      'unknown',
    progress:
      payload?.progress
        ?.completion ??
      null,
    remainingMinutes:
      payload?.progress
        ?.printTimeLeft
        ? Math.ceil(
            payload.progress.printTimeLeft / 60
          )
        : null,
    actualPrintSeconds: Number.isFinite(Number(payload?.progress?.printTime)) ? Number(payload.progress.printTime) : null,
    actualFilamentGrams: Number.isFinite(Number(payload?.job?.filamentUsed)) ? Number(payload.job.filamentUsed) : null,
    actualFilamentMillimeters: Number.isFinite(Number(payload?.job?.filamentUsedMm)) ? Number(payload.job.filamentUsedMm) : null,
    nozzleTemperature:
      temperatures.tool0
        ?.actual ??
      null,
    nozzleTargetTemperature:
      temperatures.tool0
        ?.target ??
      null,
    bedTemperature:
      temperatures.bed
        ?.actual ??
      null,
    bedTargetTemperature:
      temperatures.bed
        ?.target ??
      null,
    file:
      payload?.job
        ?.file
        ?.name ||
      null,
    raw:
      payload
  }
}

export const octoprintAdapter = {
  protocol:
    'octoprint',

  capabilities: {
    status: true,
    pause: true,
    resume: true,
    cancel: true,
    disconnect: true,
    upload: true,
    startPrint: true
  },

  async connect(
    printer,
    options = {},
    { signal } = {}
  ) {
    const baseUrl =
      buildBaseUrl(
        printer
      )

    const apiKey =
      String(
        options.apiKey ||
          ''
      ).trim()

    console.log(
      `[OctoPrint] Conectando em ${baseUrl}...`
    )

    const response =
      await printerRequest('get',
        `${baseUrl}/api/version`,
        {
          timeout: 8000,
          signal,
          headers: {
            'X-Api-Key':
              apiKey
          }
        }
      )

    return {
      connected:
        true,
      protocol:
        'octoprint',
      printer,
      baseUrl,
      apiKey,
      version:
        response.data,
      connectedAt:
        new Date()
    }
  },

  async disconnect(
    connection,
    { signal } = {}
  ) {
    if (connection) {
      connection.connected =
        false
    }

    return {
      disconnected:
        true
    }
  },

  async getStatus(
    connection,
    { signal } = {}
  ) {
    requireConnection(
      connection
    )

    const response =
      await printerRequest('get',
        `${connection.baseUrl}/api/job`,
        {
          timeout: 8000,
          signal,
          headers:
            headers(
              connection
            )
        }
      )

    const temperature =
      await printerRequest('get',
        `${connection.baseUrl}/api/printer`,
        {
          timeout: 8000,
          signal,
          headers:
            headers(
              connection
            )
        }
      )

    return normalizeStatus(
      {
        ...response.data,
        temperature:
          temperature.data
            ?.temperature
      },
      connection.printer
    )
  },

  async startPrint(
    connection,
    job,
    { signal, onDispatch } = {}
  ) {
    requireConnection(
      connection
    )

    const printFile =
      getPrintFile(
        job
      )

    signal?.throwIfAborted()

    const form =
      new FormData()

    form.append(
      'file',
      fs.createReadStream(
        printFile.localPath
      ),
      printFile.name
    )

    form.append(
      'select',
      'true'
    )

    form.append(
      'print',
      'true'
    )

    let response
    signal?.throwIfAborted()
    try {
      onDispatch?.()
      response =
      await printerRequest('post',
        `${connection.baseUrl}/api/files/local`,
        form,
        {
          timeout: 120_000,
          signal,
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          headers: {
            ...headers(
              connection
            ),
            ...form.getHeaders()
          }
        }
      )
    } catch (error) {
      const status = Number(error?.response?.status || 0)
      if (status >= 400 && status < 500 && status !== 408) throw error
      // Once dispatched, a lost response cannot authorize another physical start.
      return {
        success: true,
        uploaded: false,
        started: false,
        startConfirmation: 'unconfirmed',
        file: printFile.name
      }
    }

    return {
      success:
        true,
      uploaded:
        true,
      started:
        false,
      startConfirmation:
        'unconfirmed',
      file:
        printFile.name,
      response:
        response.data
    }
  },

  async pause(
    connection,
    { signal } = {}
  ) {
    requireConnection(
      connection
    )

    await printerRequest('post',
      `${connection.baseUrl}/api/job`,
      {
        command:
          'pause',
        action:
          'pause'
      },
      {
        timeout: 8000,
        signal,
        headers:
          headers(
            connection
          )
      }
    )

    return {
      success:
        true
    }
  },

  async resume(
    connection,
    { signal } = {}
  ) {
    requireConnection(
      connection
    )

    await printerRequest('post',
      `${connection.baseUrl}/api/job`,
      {
        command:
          'pause',
        action:
          'resume'
      },
      {
        timeout: 8000,
        signal,
        headers:
          headers(
            connection
          )
      }
    )

    return {
      success:
        true
    }
  },

  async cancel(
    connection,
    { signal } = {}
  ) {
    requireConnection(
      connection
    )

    await printerRequest('post',
      `${connection.baseUrl}/api/job`,
      {
        command:
          'cancel'
      },
      {
        timeout: 8000,
        signal,
        headers:
          headers(
            connection
          )
      }
    )

    return {
      success:
        true
    }
  }
}
