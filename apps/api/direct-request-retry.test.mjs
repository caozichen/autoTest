import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { request } from '@playwright/test'
import { currentRequestRetry, withRequestRetry } from '../../scripts/support/business-request-retry.mjs'
import { installDirectRequestRetry } from '../../scripts/support/direct-request-retry.mjs'

test('the shared retry policy excludes export jobs and counts public visits once', () => {
  const origin = 'https://forms.example.test'
  const settings = { origins: new Set([origin]), apiBaseUrl: `${origin}/api` }
  withRequestRetry(settings, () => {
    const { matches } = currentRequestRetry()
    for (const [method, path, expected] of [
      ['GET', '/api/be/form/abc/submission/export', false],
      ['GET', '/be/form/abc/submission/export/?format=xlsx', false],
      ['HEAD', '/api/be/form/abc/submission/export', false],
      ['GET', '/api/be/form/abc/submission/export-fields', true],
      ['GET', '/api/be/form/abc/submission/export/word/template', true],
      ['GET', '/f/form/abc', false],
      ['GET', '/api/f/form/abc/?language=zh_CN', false],
      ['GET', '/api/f/form/abc?skip_visit=0', false],
      ['GET', '/api/f/form/abc?skip_visit=1&skip_visit=0', false],
      ['GET', '/api/f/form/abc?skip_visit=1', true],
      ['GET', '/api/f/form/abc?skip_visit=true', true],
      ['GET', '/api/f/form/abc/signatory-list', true],
      ['HEAD', '/api/f/form/abc', true],
    ]) {
      assert.equal(matches({ method, url: origin + path }), expected, `${method} ${path}`)
    }
  })
})

async function fixture(t, respond) {
  const calls = []
  const retries = []
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers['x-test-header']])
    respond(req, res, calls.length)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const api = await request.newContext({ baseURL: base })
  t.after(async () => {
    await api.dispose()
    await new Promise(resolve => server.close(resolve))
  })
  const fetchOriginal = installDirectRequestRetry(api, {
    matches: ({ method, url }) => method === 'GET' && url.startsWith(base + '/api/'),
    retry: async ({ method, url, status, sendAgain }) => {
      retries.push([method, url, status])
      return sendAgain()
    },
  }, base)
  return { api, base, calls, retries, fetchOriginal }
}

test('the get shortcut replays just the failed request with its query and header', async t => {
  const { api, base, calls, retries } = await fixture(t, (_req, res, index) => {
    res.writeHead(index === 1 ? 503 : 200)
    res.end(String(index))
  })
  const options = { params: { page: 1 }, headers: { 'x-test-header': 'fixture' }, failOnStatusCode: true }
  const response = await api.get('/api/list?sort=name', options)
  assert.equal(await response.text(), '2')
  assert.deepEqual(retries, [['GET', base + '/api/list?sort=name&page=1', 503]])
  assert.deepEqual(calls, Array(2).fill(['GET', '/api/list?sort=name&page=1', 'fixture']))
  await api.fetch(base + '/api/list', { method: 'GET' })
  assert.equal(retries.length, 1)
  assert.equal(calls.length, 3)
})

test('writes retain failOnStatusCode and raw fetch does not recurse through retries', async t => {
  const { api, calls, retries, fetchOriginal } = await fixture(t, (_req, res) => {
    res.writeHead(502).end()
  })
  await assert.rejects(api.post('/api/publish', { data: 'draft', failOnStatusCode: true }), /502/)
  assert.equal((await fetchOriginal('/api/list')).status(), 502)
  assert.deepEqual(calls.map(call => call[0]), ['POST', 'GET'])
  assert.deepEqual(retries, [])
})

test('redirects into a failed destination do not replay the original chain', async t => {
  const { api, calls, retries } = await fixture(t, (req, res) => {
    if (req.url === '/api/list') res.writeHead(302, { location: '/elsewhere' }).end()
    else res.writeHead(502).end()
  })
  await assert.rejects(api.get('/api/list', { failOnStatusCode: true }), /502/)
  assert.equal((await api.get('/api/list', { failOnStatusCode: false })).status(), 502)
  assert.deepEqual(retries, [])
  assert.deepEqual(calls.map(call => call[1]), ['/api/list', '/elsewhere', '/api/list', '/elsewhere'])
})
