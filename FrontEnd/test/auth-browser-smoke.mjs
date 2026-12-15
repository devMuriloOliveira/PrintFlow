// Local-only browser smoke test. Start Nuxt with NUXT_PUBLIC_API_BASE pointing
// to 127.0.0.1:34471 before running; no real accounts or providers are used.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const frontendOrigin = 'http://127.0.0.1:31571'
const adminOrigin = 'http://127.0.0.1:31572'
const apiOrigin = 'http://127.0.0.1:34471'
const requests = []
const scenario = process.env.FILA_AUTH_BROWSER_SCENARIO || 'anonymous'
const refreshDelayMs = scenario === 'authenticated-fast' ? 0 : 1800
let refreshCompleted = false
let refreshStartedAt = 0
let googleAttempts = 0
let resendAttempts = 0
const api = createServer((req, res) => {
  const route = new URL(req.url, apiOrigin).pathname
  requests.push(`${req.method} ${route}`)
  if ([frontendOrigin, adminOrigin].includes(req.headers.origin)) res.setHeader('Access-Control-Allow-Origin', req.headers.origin)
  res.setHeader('Access-Control-Allow-Credentials', 'true')
  res.setHeader('Access-Control-Allow-Headers', 'content-type')
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS')
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  req.resume()
  if (route === '/api/auth/refresh') {
    refreshStartedAt = Date.now()
    setTimeout(() => {
      refreshCompleted = true
      if (scenario.startsWith('authenticated')) {
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')
        res.writeHead(200); res.end(JSON.stringify({ accessToken: `fixture.${payload}.fixture`, user: { id: 'local-user', tenantId: 'local-tenant', role: 'owner', name: 'Teste', email: 'fixture@example.test' } }))
      } else { res.writeHead(401); res.end('{}') }
    }, refreshDelayMs)
    return
  }
  if (route === '/api/auth/login') { res.writeHead(202); return res.end(JSON.stringify({ mfaRequired: true, challengeToken: 'local-fixture' })) }
  if (route === '/api/auth/google') {
    googleAttempts++
    if (googleAttempts === 1) { res.writeHead(409); return res.end(JSON.stringify({ googleSignupRequired: true, profile: { name: 'Pessoa teste', email: 'google@example.test' } })) }
    res.writeHead(202); return res.end(JSON.stringify({ mfaRequired: true, challengeToken: 'local-google-fixture' }))
  }
  if (route === '/api/auth/mfa/login') { res.writeHead(400); return res.end(JSON.stringify({ error: 'Código inválido' })) }
  if (route === '/api/auth/register') { res.writeHead(202); return res.end(JSON.stringify({ verificationRequired: true })) }
  if (route === '/api/auth/verify-email/resend') {
    resendAttempts++
    if (resendAttempts === 2) { res.writeHead(429); return res.end(JSON.stringify({ error: 'Limite atingido' })) }
    res.writeHead(202); return res.end(JSON.stringify({ message: 'Solicitação recebida.' }))
  }
  if (route === '/api/auth/verify-email') { res.writeHead(400); return res.end(JSON.stringify({ error: 'Link inválido' })) }
  res.writeHead(404); res.end('{}')
})
await new Promise((resolve, reject) => api.once('error', reject).listen(34471, '127.0.0.1', resolve))
const profile = await mkdtemp(join(tmpdir(), 'filamind-auth-browser-'))
const chrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--proxy-server=http://127.0.0.1:9',
  `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'
], { stdio: 'ignore', windowsHide: true })

let socket
try {
  let port
  for (let i = 0; i < 100 && !port; i++) {
    if (chrome.exitCode !== null) throw new Error(`Chrome exited: ${chrome.exitCode}`)
    try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]) } catch { await delay(100) }
  }
  if (!port) throw new Error('Chrome DevTools did not start')
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find(target => target.type === 'page')
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let sequence = 0
  const pending = new Map()
  const exceptions = []
  const blockedOrigins = new Set()
  socket.onmessage = event => {
    const message = JSON.parse(event.data)
    if (message.id) {
      const callback = pending.get(message.id)
      if (callback) { pending.delete(message.id); message.error ? callback.reject(new Error(message.error.message)) : callback.resolve(message.result) }
    } else if (message.method === 'Fetch.requestPaused') {
      const url = message.params.request.url
      if (url === 'https://accounts.google.com/gsi/client') {
        const fixture = "window.google={accounts:{id:{initialize(o){this.callback=o.callback},renderButton(el){const b=document.createElement('button');b.type='button';b.textContent='Google fixture';b.dataset.googleFixture='true';b.onclick=()=>this.callback({credential:'local-fixture'});el.appendChild(b)}}}}"
        void call('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }], body: Buffer.from(fixture).toString('base64') }).catch(error => { if (!/Invalid InterceptionId/.test(error.message)) exceptions.push(error.message) })
        return
      }
      const allowed = url.startsWith(`${frontendOrigin}/`) || url.startsWith(`${adminOrigin}/`) || url.startsWith(`${apiOrigin}/`) || url.startsWith('data:')
      if (!allowed) { try { blockedOrigins.add(new URL(url).origin) } catch {} }
      void call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? { requestId: message.params.requestId } : { requestId: message.params.requestId, errorReason: 'BlockedByClient' }).catch(error => {
        if (!/Invalid InterceptionId/.test(error.message)) exceptions.push(error.message)
      })
    } else if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(message.params.exceptionDetails.text)
    }
  }
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value
  const waitFor = async expression => {
    for (let i = 0; i < 150; i++) { if (await evaluate(expression)) return; await delay(100) }
    throw new Error(`Timed out waiting for ${expression}`)
  }
  const click = async expression => {
    let point = await evaluate(`(() => { const e = ${expression}; if (!e) return null; const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
    assert.ok(point, `Missing element: ${expression}`)
    if (point.y < 0 || point.y > 844) {
      await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 100, y: 300, deltaX: 0, deltaY: point.y - 422 })
      await delay(300)
      point = await evaluate(`(() => { const r=(${expression}).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
    }
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
  }
  const type = async (selector, value) => {
    await click(`document.querySelector(${JSON.stringify(selector)})`)
    await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    await call('Input.insertText', { text: value })
  }
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  const navigationStart = Date.now()
  await call('Page.navigate', { url: `${frontendOrigin}${scenario === 'protected' ? '/vendas' : '/login'}` })
  if (scenario === 'authenticated-fast') {
    await waitFor("location.pathname === '/'")
    assert.equal(requests.includes('POST /api/auth/login'), false)
    console.log(JSON.stringify({ status: 'passed', scenario, refreshDelayMs, redirectedTo: '/', requests }))
  } else {
  await waitFor("Boolean(document.querySelector('input[type=email]'))")
  const loginVisibleMs = Date.now() - navigationStart
  const loginBeforeRefresh = !refreshCompleted
  const loginAfterRefreshStartedMs = refreshStartedAt ? Date.now() - refreshStartedAt : null
  if (scenario === 'protected') {
    assert.equal(loginBeforeRefresh, false, 'Protected page must wait for session restoration')
    assert.equal(await evaluate('location.pathname'), '/login')
    console.log(JSON.stringify({ status: 'passed', scenario, refreshDelayMs, loginVisibleMs, loginBeforeRefresh, requests }))
  } else {
  assert.equal(loginBeforeRefresh, true, 'Login form should appear while session restoration is pending')
  assert.equal(await evaluate("document.querySelector('button[type=submit]').disabled"), true, 'Login submission should wait for session restoration')
  if (scenario === 'authenticated') {
    await waitFor("location.pathname === '/'")
    assert.equal(requests.includes('POST /api/auth/login'), false)
    console.log(JSON.stringify({ status: 'passed', scenario, refreshDelayMs, loginVisibleMs, loginBeforeRefresh, redirectedTo: '/', requests }))
  } else {
  const overflow = await evaluate('document.documentElement.scrollWidth > innerWidth')
  assert.equal(overflow, false, 'Login overflowed at 390px')
  const loginImage = await call('Page.captureScreenshot', { format: 'png' })
  const imagePath = join(profile, 'login-390.png')
  await writeFile(imagePath, Buffer.from(loginImage.data, 'base64'))
  await waitFor("!document.querySelector('button[type=submit]')?.disabled")
  await waitFor("Boolean(document.querySelector('[data-google-fixture]'))")
  const focusOrder = []
  for (let i = 0; i < 8; i++) {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    focusOrder.push(await evaluate("document.activeElement?.getAttribute('autocomplete') || document.activeElement?.textContent?.trim().slice(0,40) || ''"))
  }
  assert.ok(focusOrder.includes('email'), 'Email was not reachable with Tab')
  assert.ok(focusOrder.includes('current-password'), 'Password was not reachable with Tab')
  assert.ok(await evaluate("Boolean(document.querySelector('.auth-password-input button'))"), 'Password visibility control is available')
  assert.equal(await evaluate("document.querySelector('.auth-password-input button')?.getAttribute('aria-label')"), 'Mostrar senha')
  assert.equal(await evaluate("document.querySelector('.auth-password-input button')?.getAttribute('aria-pressed')"), 'false')
  await click("document.querySelector('.auth-password-input button')")
  assert.equal(await evaluate("document.querySelector('input[autocomplete=current-password]')?.type"), 'text')
  assert.equal(await evaluate("document.querySelector('.auth-password-input button')?.getAttribute('aria-label')"), 'Ocultar senha')
  assert.equal(await evaluate("document.querySelector('.auth-password-input button')?.getAttribute('aria-pressed')"), 'true')
  await click("document.querySelector('.auth-password-input button')")
  assert.equal(await evaluate("document.querySelector('input[autocomplete=current-password]')?.type"), 'password')
  await click("document.querySelector('[data-google-fixture]')")
  await waitFor("Boolean(document.querySelector('input[autocomplete=organization]'))")
  assert.equal(await evaluate("Boolean(document.querySelector('input[type=password]'))"), false)
  await click("[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Entrar')")
  await waitFor("Boolean(document.querySelector('input[type=password]')) && !document.querySelector('.auth-access__content')?.inert")
  await click("document.querySelector('[data-google-fixture]')")
  await waitFor("Boolean(document.querySelector('input[autocomplete=one-time-code]'))")
  assert.equal(await evaluate("Boolean(document.querySelector('input[type=password]'))"), false)
  await type('input[autocomplete=one-time-code]', '000000')
  await click("document.querySelector('button[type=submit]')")
  await waitFor("Boolean(document.querySelector('[role=alert]'))")
  await type('input[type=email]', 'person@example.test')
  await type('input[type=password]', 'FakePassword1!')
  await click("document.querySelector('button[type=submit]')")
  await waitFor("Boolean(document.querySelector('input[autocomplete=one-time-code]'))")
  assert.equal(await evaluate("document.activeElement?.getAttribute('autocomplete')"), 'one-time-code')
  await type('input[autocomplete=one-time-code]', '000000')
  await click("document.querySelector('button[type=submit]')")
  await waitFor("Boolean(document.querySelector('[role=alert]'))")
  assert.match(await evaluate("document.querySelector('[role=alert]')?.innerText"), /Inicie o acesso novamente/)
  await click("[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Criar conta')")
  await waitFor("Boolean(document.querySelector('input[autocomplete=organization]'))")
  await waitFor("!document.querySelector('.auth-access__content')?.inert")
  assert.equal(await evaluate("document.querySelectorAll('.auth-document-kind button[aria-pressed=true]').length"), 1)
  await type('input[autocomplete=name]', 'Pessoa de Teste')
  await type('input[autocomplete=organization]', 'Empresa de Teste')
  await click("document.querySelectorAll('input[autocomplete=new-password]')[1]")
  await call('Input.insertText', { text: 'FakePassword1!' })
  await click("document.querySelector('button[type=submit]')")
  try { await waitFor("Boolean(document.querySelector('.auth-confirmation'))") }
  catch (error) {
    console.error(JSON.stringify({ requests, error: await evaluate("document.querySelector('[role=alert]')?.innerText || ''"), invalid: await evaluate("[...document.querySelectorAll('input:invalid')].map(e=>({type:e.type,autocomplete:e.autocomplete,validity:e.validationMessage}))") }))
    throw error
  }
  assert.match(await evaluate("document.querySelector('.auth-confirmation').innerText"), /Confira seu e-mail/)
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: false })
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Registration overflowed at 320px')
  const registerImage = await call('Page.captureScreenshot', { format: 'png' })
  const registerImagePath = join(profile, 'registro-320.png')
  await writeFile(registerImagePath, Buffer.from(registerImage.data, 'base64'))
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Registration overflowed at 1440px')
  assert.ok(requests.includes('POST /api/auth/login'))
  assert.equal(requests.filter(request => request === 'POST /api/auth/google').length, 2)
  assert.ok(requests.includes('POST /api/auth/mfa/login'))
  assert.ok(requests.includes('POST /api/auth/register'))
  await click("document.querySelector('.auth-confirmation .auth-verification-link')")
  await waitFor("location.pathname === '/verificar-email' && Boolean(document.querySelector('.verification-resend input'))")
  await type('.verification-resend input', 'fixture@example.test')
  await click("document.querySelector('.verification-resend button[type=submit]')")
  await waitFor("Boolean(document.querySelector('.verification-message[role=status]'))")
  assert.match(await evaluate("document.querySelector('.verification-message').innerText"), /Se houver um cadastro pendente/)
  await click("document.querySelector('.verification-resend button[type=submit]')")
  await waitFor("Boolean(document.querySelector('.verification-resend [role=alert]'))")
  assert.match(await evaluate("document.querySelector('.verification-resend [role=alert]').innerText"), /Aguarde/)
  await click("document.querySelector('.verification-resend button[type=submit]')")
  await waitFor("Boolean(document.querySelector('.verification-message[role=status]'))")
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: false })
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Verification overflowed at 320px')
  const verificationImage = await call('Page.captureScreenshot', { format: 'png' })
  const verificationImagePath = join(profile, 'verificacao-320.png')
  await writeFile(verificationImagePath, Buffer.from(verificationImage.data, 'base64'))
  await call('Page.navigate', { url: `${frontendOrigin}/verificar-email?token=local-fixture` })
  await waitFor("Boolean(document.querySelector('.verification-resend input')) && Boolean(document.querySelector('[role=alert]'))")
  assert.equal(requests.filter(request => request === 'POST /api/auth/verify-email/resend').length, 3)
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Verification overflowed at 1440px')
  await call('Page.navigate', { url: `${adminOrigin}/login` })
  await waitFor("Boolean(document.querySelector('input[autocomplete=username]'))")
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Admin login overflowed at 1440px')
  const adminLabelFontSize = await evaluate("parseFloat(getComputedStyle(document.querySelector('.login-box label')).fontSize)")
  assert.ok(adminLabelFontSize >= 13, 'Admin login label is too small')
  const adminImage = await call('Page.captureScreenshot', { format: 'png' })
  const adminImagePath = join(profile, 'admin-1440.png')
  await writeFile(adminImagePath, Buffer.from(adminImage.data, 'base64'))
  await type('input[autocomplete=username]', 'admin@example.test')
  await type('input[autocomplete=current-password]', 'FakePassword1!')
  await click("document.querySelector('button[type=submit]')")
  await waitFor("Boolean(document.querySelector('input[autocomplete=one-time-code]'))")
  assert.equal(await evaluate("document.activeElement?.getAttribute('autocomplete')"), 'one-time-code')
  await type('input[autocomplete=one-time-code]', '000000')
  await click("document.querySelector('button[type=submit]')")
  await waitFor("Boolean(document.querySelector('[role=alert]'))")
  assert.match(await evaluate("document.querySelector('[role=alert]')?.innerText"), /Inicie o acesso novamente/)
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: false })
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'Admin login overflowed at 320px')
  assert.deepEqual(exceptions, [])
  console.log(JSON.stringify({ status: 'passed', viewports: ['320x844', '390x844', '1440x900'], customerMfa: 'challenge and rejected code', adminMfa: 'challenge and rejected code', registration: 'persistent confirmation', focusOrder, adminLabelFontSize, refreshDelayMs, loginVisibleMs, loginAfterRefreshStartedMs, loginBeforeRefresh, overflow, screenshots: [imagePath, registerImagePath, verificationImagePath, adminImagePath], requests, blockedOrigins: [...blockedOrigins], exceptions }))
  }
  }
  }
} finally {
  if (socket) socket.close()
  chrome.kill()
  await new Promise(resolve => api.close(resolve))
}
