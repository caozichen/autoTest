import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DEFAULT_APP_SETTINGS_DIRECTORY } from './app-settings-store.mjs'

// One local Runner serves both web and pipeline writes. Share the queue even
// across store instances for the same file so read/compare/write is serialized.
const writes = new Map()
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/
const maxFutureSkewMs = 60_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validEnvironmentId(value) {
  return typeof value === 'string' && value.length <= 200
    && Boolean(value.trim()) && !controlCharacters.test(value)
}

function validStatus(value) {
  return isRecord(value) && typeof value.successful === 'boolean'
    && Number.isSafeInteger(value.completedAt) && value.completedAt >= 0
    && value.completedAt <= 8_640_000_000_000_000 // JavaScript Date's upper limit, in milliseconds.
}

export function parseEnvironmentLoginStatus(payload) {
  if (!validStatus(payload) || !validEnvironmentId(payload.environmentId)
    || payload.completedAt > Date.now() + maxFutureSkewMs) {
    throw Object.assign(new Error('环境登录状态格式无效'), { statusCode: 400 })
  }
  const { environmentId, successful, completedAt } = payload
  // Keep only the metadata, even if a caller includes other fields.
  return { environmentId, successful, completedAt }
}

export class EnvironmentLoginStatusStore {
  constructor({ directory = DEFAULT_APP_SETTINGS_DIRECTORY } = {}) {
    this.directory = resolve(directory)
    this.path = join(this.directory, 'environment-login-status.json')
  }

  async read() {
    let raw
    try { raw = await readFile(this.path, 'utf8') }
    catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
    const snapshot = JSON.parse(raw)
    if (!isRecord(snapshot)) throw new Error('环境登录状态文件格式无效')
    return Object.fromEntries(Object.entries(snapshot).map(([id, status]) => {
      if (!validEnvironmentId(id) || !validStatus(status)) throw new Error('环境登录状态文件格式无效')
      const { successful, completedAt } = status
      return [id, { successful, completedAt }]
    }))
  }

  async record(payload) {
    const { environmentId, successful, completedAt } = parseEnvironmentLoginStatus(payload)
    const operation = (writes.get(this.path) ?? Promise.resolve()).then(async () => {
      const statuses = await this.read()
      const previous = Object.hasOwn(statuses, environmentId) ? statuses[environmentId] : null
      if (previous && (previous.completedAt > completedAt
        || (previous.completedAt === completedAt && previous.successful === successful))) return
      const next = { ...statuses, [environmentId]: { successful, completedAt } }
      const temporary = `${this.path}.${randomUUID()}.tmp`
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true })
        await rename(temporary, this.path)
      } finally {
        await rm(temporary, { force: true })
      }
    })
    const tail = operation.catch(() => undefined)
    writes.set(this.path, tail)
    void tail.then(() => { if (writes.get(this.path) === tail) writes.delete(this.path) })
    await operation
  }
}
