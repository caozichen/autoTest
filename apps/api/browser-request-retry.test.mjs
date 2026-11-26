import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { withRequestRetry } from '../../scripts/support/business-request-retry.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'

test('closing a popup during CDP setup does not raise an unhandled listener rejection', async () => {
  const failures = []
  await withRequestRetry({
    origins: new Set(['http://fixture.test']), apiBaseUrl: 'http://fixture.test/api',
    signal: new AbortController().signal, onFailure: error => failures.push(error),
  }, async () => {
    const browser = await launchGoogleChrome()
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      const openSession = context.newCDPSession.bind(context)
      let started
      const installing = new Promise(resolve => { started = resolve })
      let resume
      const closed = new Promise(resolve => { resume = resolve })
      let detached
      const cleanup = new Promise(resolve => { detached = resolve })
      context.newCDPSession = async target => {
        const session = await openSession(target)
        const send = session.send.bind(session)
        const detach = session.detach.bind(session)
        session.detach = () => detach().finally(detached)
        session.send = async (...args) => {
          if (args[0] === 'Fetch.enable') {
            started()
            await closed
          }
          return send(...args)
        }
        return session
      }
      const [popup] = await Promise.all([
        context.waitForEvent('page'), page.evaluate(() => { window.open('about:blank') }),
      ])
      await installing
      await popup.close()
      resume()
      await cleanup
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(failures, [])
    } finally {
      await browser.close()
    }
  })
})

test('one UI action exposes one HTTP result while business reads retry and writes run once', async t => {
  const requests = []
  const statuses = {
    '/api/recover': [502, 503, 200],
    '/api/ok': [200],
    '/api/write': [502],
    '/api/exhaust': [503, 502, 500],
    '/api/omit': [503, 200],
  }
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`
        <button onclick="window.clicks++; fetch('/api/recover', {headers: {Authorization: 'Bearer fixture'}})
          .then(res => res.json()).then(body => document.querySelector('output').textContent = body.status)">Sort</button>
        <output></output><script>window.clicks=0; document.cookie='fixture=session'</script>`)
      return
    }
    const attempt = requests.filter(entry => entry.path === req.url).length
    requests.push({ path: req.url, method: req.method, headers: req.headers })
    if (req.url === '/api/redirect') return res.writeHead(302, { location: '/api/target' }).end()
    if (req.url === '/api/target') return res.writeHead(200).end('target')
    if (req.url === '/api/cached') {
      const headers = { etag: '"fixture-v1"', 'cache-control': 'no-cache' }
      return req.headers['if-none-match'] === headers.etag
        ? res.writeHead(304, headers).end()
        : res.writeHead(200, headers).end('cached')
    }
    if (!statuses[req.url]) return res.writeHead(404).end()
    const status = statuses[req.url][attempt] ?? 500
    if (req.url === '/api/omit') res.setHeader('set-cookie', 'ignored=session; Path=/')
    if (req.url === '/api/recover' && status === 200) res.setHeader('set-cookie', 'restored=session; Path=/')
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ status }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const warnings = []
  const failures = []
  const sleeps = []
  await withRequestRetry({
    origins: new Set([origin]), apiBaseUrl: origin + '/api', signal: new AbortController().signal,
    logger(level, message) { if (level === 'warning') warnings.push(message) },
    onFailure(error) { failures.push(error) },
    sleep: async ms => { sleeps.push(ms) },
  }, async () => {
    const browser = await launchGoogleChrome()
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      const visibleStatuses = []
      page.on('response', response => {
        if (response.url().endsWith('/api/recover')) visibleStatuses.push(response.status())
      })
      await page.goto(origin)
      const [response] = await Promise.all([
        page.waitForResponse(candidate => candidate.url().endsWith('/api/recover')),
        page.getByRole('button', { name: 'Sort' }).click(),
      ])
      assert.equal(response.status(), 200)
      await page.waitForFunction(() => document.querySelector('output').textContent === '200')
      assert.equal(await page.evaluate(() => window.clicks), 1)
      assert.deepEqual(visibleStatuses, [200])
      assert.ok((await context.cookies()).some(cookie => cookie.name === 'restored'))
      const read = (path, options) => page.evaluate(async ([path, options]) =>
        (await fetch(path, options)).text(), [path, options])
      assert.equal(await read('/api/redirect'), 'target')
      assert.equal(await read('/api/cached'), 'cached')
      assert.equal(await read('/api/cached'), 'cached')
      assert.equal(await read('/api/omit', { credentials: 'omit' }), '{"status":200}')
      assert.ok(!(await context.cookies()).some(cookie => cookie.name === 'ignored'))
      for (const [path, method, expected] of [['ok', 'GET', 200], ['write', 'POST', 502], ['exhaust', 'GET', 503]]) {
        const status = await page.evaluate(async ([path, method]) => (await fetch('/api/' + path, { method })).status, [path, method])
        assert.equal(status, expected)
      }
    } finally {
      await browser.close()
    }
  })
  const recovered = requests.filter(request => request.path === '/api/recover')
  assert.equal(recovered.length, 3)
  assert.ok(recovered.every(request => request.method === 'GET' && request.headers.cookie === 'fixture=session'
    && request.headers.authorization === 'Bearer fixture'))
  assert.equal(requests.filter(request => request.path === '/api/ok').length, 1)
  assert.equal(requests.filter(request => request.path === '/api/write' && request.method === 'POST').length, 1)
  assert.equal(requests.filter(request => request.path === '/api/exhaust').length, 3)
  assert.equal(requests.filter(request => request.path === '/api/redirect').length, 1)
  assert.equal(requests.filter(request => request.path === '/api/target').length, 1)
  const cached = requests.filter(request => request.path === '/api/cached')
  assert.equal(cached.length, 2)
  assert.equal(cached[1].headers['if-none-match'], '"fixture-v1"')
  const omitted = requests.filter(request => request.path === '/api/omit')
  assert.equal(omitted.length, 2)
  assert.ok(omitted.every(request => !request.headers.cookie))
  assert.deepEqual(sleeps, [5000, 5000, 5000, 5000, 5000])
  assert.ok(warnings.some(message => message.includes('可能存在网络波动问题') && message.includes('/api/recover')))
  assert.ok(failures.some(error => error.message.includes('503、502、500')))
})
