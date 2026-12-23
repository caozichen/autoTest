import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { attachNetworkObserver } from '../../scripts/support/api-response-recorder.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'

test('Chrome keeps fetched static JSON as resource evidence across language navigation, including HTTP failures', async t => {
  const regionPath = '/project/form-building/v0.0.5/area-tree.en-US.83295e280aec.json'
  const missingPath = '/project/form-building/v0.0.5/missing-regions.json'
  const businessPath = '/api/be/form/export.json'
  const requests = new Map()
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    requests.set(path, (requests.get(path) ?? 0) + 1)
    if ([regionPath, missingPath, businessPath].includes(path)) {
      response.writeHead(path === missingPath ? 404 : 200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(path === businessPath
        ? { code: 30001, message: '业务校验失败' }
        : { regions: [{ name: 'Hong Kong' }] }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(path === '/en' ? '<h1>English</h1>' : `<button>切换语言</button><script>
      document.querySelector('button').onclick = async () => {
        await Promise.all(${JSON.stringify([regionPath, missingPath])}.map(path => fetch(path).then(response => response.json())))
        location.assign('/en')
      }
    </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const context = await browser.newContext()
  const observer = attachNetworkObserver(context, { initialPhase: '切换语言' })
  t.after(() => observer.stop())
  await observer.ready
  const page = await context.newPage()
  const origin = `http://127.0.0.1:${server.address().port}`
  await page.goto(origin)
  // Check business JSON capture before navigating; only static resources are
  // intentionally raced with navigation, which can release Chrome's API body.
  await page.evaluate(async path => (await fetch(path)).json(), businessPath)
  assert.equal(await observer.waitForIdle({ timeoutMs: 2000 }), true)
  await page.getByRole('button', { name: '切换语言' }).click()
  await page.waitForURL(`${origin}/en`)
  const result = await observer.stop()

  const region = result.resources.find(entry => new URL(entry.url).pathname === regionPath)
  assert.ok(region)
  assert.equal(region.status, 200)
  assert.equal(region.ok, true)
  assert.equal(region.resourceType, 'fetch')
  assert.equal(region.phase, '切换语言')
  assert.equal(region.warning, undefined)
  assert.equal(region.bodyReadError, undefined)
  const missing = result.resources.find(entry => new URL(entry.url).pathname === missingPath)
  assert.equal(missing?.status, 404)
  assert.equal(missing?.ok, false)
  assert.equal(missing?.failureKind, 'http')
  assert.deepEqual(result.api.find(entry => new URL(entry.url).pathname === businessPath)?.responseBody,
    { code: 30001, message: '业务校验失败' })
  assert.equal(result.api.length, 1)
  assert.equal(result.summary.api.warnings, 0)
  for (const path of [regionPath, missingPath, businessPath]) assert.equal(requests.get(path), 1)
})

test('detail retries on the original image, keeps failed attempts and isolates later phases', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const context = await browser.newContext()
  const reports = []
  const observer = attachNetworkObserver(context, {
    initialPhase: '原详情', verifyDetailImages: true, onResourceResponse: entry => reports.push(entry),
  })
  await observer.ready
  const page = await context.newPage()
  const attempts = new Map()
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="4"/>'
  await page.route('**/*', route => {
    const { pathname, search } = new URL(route.request().url())
    if (pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<img src="/retry.png?sig=original"><img src="/down.png"><img src="https://file.lingxi.com.hk/custom/ai-assistant.png">' })
    const count = 1 + (attempts.get(pathname + search) || 0)
    attempts.set(pathname + search, count)
    if ((pathname === '/retry.png' && count >= 2) || count >= 4) {
      return route.fulfill({ contentType: 'image/svg+xml', body: svg })
    }
    return route.abort('connectionclosed')
  })
  await page.goto('https://fixture.test/')
  await observer.verifyImages(page, page.locator('img'), 3000)
  assert.equal(attempts.get('/retry.png?sig=original'), 2)
  assert.equal(attempts.get('/down.png'), 3)
  assert.equal(attempts.get('/custom/ai-assistant.png'), 1)
  observer.setPhase('后续页面')
  await page.evaluate(() => { const img = document.images[1]; img.src = img.src; return img.decode() })
  const evidence = await observer.stop()
  assert.equal(evidence.resources.length, reports.length)
  const failed = path => reports.filter(x => x.url.includes(path) && !x.ok)
  assert.ok(failed('/retry.png').some(x => x.warning && x.error.includes('已恢复')))
  assert.ok(failed('/custom/ai-assistant.png').some(x => x.warning))
  assert.ok(failed('/down.png').some(x => !x.warning && x.phase === '原详情'))
})

test('detail validation retains broken inline images without exposing their contents', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: '<img src="data:image/png;base64,brokenInlinePayload">' }))
  const observer = attachNetworkObserver(page, { verifyDetailImages: true })
  await observer.ready
  await page.goto('https://fixture.test/')
  await observer.verifyImages(page, page.locator('img'), 1000)
  const { resources } = await observer.stop()
  const failed = resources.filter(x => !x.ok && !x.warning)
  assert.equal(failed.length, 1)
  assert.match(failed[0].error, /无法解码/)
  assert.doesNotMatch(JSON.stringify(failed), /brokenInlinePayload/)
})
