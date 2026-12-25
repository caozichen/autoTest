import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AppSettingsStore } from './app-settings-store.mjs'
import { EnvironmentLoginStatusStore } from './environment-login-status-store.mjs'
import { createRunnerServer } from './server.mjs'

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'autotest-login-status-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('concurrent status reports keep the greatest completion timestamp for each environment', async t => {
  const directory = await temporaryDirectory(t)
  const first = new EnvironmentLoginStatusStore({ directory })
  const second = new EnvironmentLoginStatusStore({ directory })
  assert.deepEqual(await first.read(), {})

  await Promise.all([
    first.record({ environmentId: 'env-one', successful: false, completedAt: 300 }),
    second.record({ environmentId: 'env-two', successful: false, completedAt: 50 }),
    second.record({ environmentId: 'env-one', successful: true, completedAt: 100 }),
    first.record({ environmentId: 'env-two', successful: true, completedAt: 200 }),
    second.record({ environmentId: 'env-one', successful: true, completedAt: 300 }),
    second.record({ environmentId: 'env-one', successful: true, completedAt: 300 }),
    second.record({ environmentId: '__proto__', successful: true, completedAt: 20 }),
  ])

  const restarted = new EnvironmentLoginStatusStore({ directory })
  assert.deepEqual(await restarted.read(), {
    'env-one': { successful: true, completedAt: 300 },
    'env-two': { successful: true, completedAt: 200 },
    ['__proto__']: { successful: true, completedAt: 20 },
  })
})

async function serve(directory) {
  const server = createRunnerServer({
    allowedOrigins: new Set(['http://localhost:5173']),
    appSettingsStore: new AppSettingsStore({ directory }),
    runRecordDirectory: join(directory, 'records'),
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/environment-login-status`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('Runner reads and writes only status metadata under its app-settings directory', async t => {
  const directory = await temporaryDirectory(t)
  const runner = await serve(directory)
  const origin = 'http://localhost:5173'
  const status = { environmentId: 'env-test', successful: false, completedAt: 1234 }
  const post = (body, requestOrigin = origin) => fetch(runner.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: requestOrigin },
    body: JSON.stringify(body),
  })
  try {
    const empty = await fetch(runner.url, { headers: { Origin: origin } })
    assert.equal(empty.headers.get('access-control-allow-origin'), origin)
    assert.equal(empty.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await empty.json(), { statuses: {} })

    assert.equal((await post(status, 'http://other.test')).status, 403)
    assert.equal((await fetch(runner.url, { method: 'PATCH' })).status, 405)
    for (const body of [null, [], {}, { ...status, environmentId: '   ' }, { ...status, environmentId: 'env\nother' },
      { ...status, successful: 'false' }, { ...status, completedAt: '1234' }, { ...status, completedAt: -1 },
      { ...status, completedAt: 1.5 }, { ...status, completedAt: Date.now() + 120_000 }]) {
      assert.equal((await post(body)).status, 400)
    }
    const malformed = await fetch(runner.url, { method: 'POST', body: '{' })
    assert.equal(malformed.status, 400)

    const response = await post({ ...status, response: { token: 'fixture-secret' }, error: 'fixture-error' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {})
    assert.equal((await post({ ...status, successful: true, completedAt: 1000 })).status, 200)
  } finally {
    await runner.close()
  }

  const expected = { 'env-test': { successful: false, completedAt: 1234 } }
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'environment-login-status.json'), 'utf8')), expected)
  const restarted = await serve(directory)
  try {
    assert.deepEqual(await (await fetch(restarted.url)).json(), { statuses: expected })
  } finally {
    await restarted.close()
  }
})
