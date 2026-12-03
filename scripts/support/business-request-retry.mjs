import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'

const activePolicy = new AsyncLocalStorage()

export function currentRequestRetry() {
  return activePolicy.getStore()
}

export function withRequestRetry(options, action) {
  return activePolicy.run(createRequestRetry(options), action)
}

function createRequestRetry({ origins, apiBaseUrl, logger, signal, onFailure, recordAttempt, sleep = delay }) {
  const api = new URL(apiBaseUrl)
  const prefix = api.pathname.replace(/\/+$/, '')
  const paths = new Set([...origins].flatMap(origin => ['/api/', '/be/', '/f/form/'].map(path => origin + path)))
  if (prefix) paths.add(api.origin + prefix + '/')
  const urlPrefixes = [...paths]
  return {
    urlPrefixes,
    signal,
    onFailure,
    matches({ url, method }) {
      if (method !== 'GET' && method !== 'HEAD') return false
      if (!urlPrefixes.some(path => url.startsWith(path))) return false
      const { pathname, searchParams } = new URL(url)
      // The export endpoint can enqueue work even though the route accepts GET.
      if (/\/be\/form\/[^/]+\/submission\/export\/?$/.test(pathname)) return false
      if (method === 'GET' && /\/f\/form\/[^/]+\/?$/.test(pathname)) {
        const skipVisit = searchParams.getAll('skip_visit')
        return skipVisit.length === 1 && /^(1|true|on|yes)$/i.test(skipVisit[0].trim())
      }
      return true
    },
    async retry({ url, method, status, sendAgain, signal: localSignal }) {
      const statuses = [status]
      const entry = { method, url: url.split('?')[0], phase: '业务接口重试' }
      const target = method + ' ' + new URL(url).pathname
      const stop = localSignal ? AbortSignal.any([signal, localSignal]) : signal
      for (let attempt = 2; attempt <= 3; attempt++) {
        stop.throwIfAborted()
        const previous = statuses.at(-1)
        const reason = previous ? `HTTP ${previous}` : '未收到响应'
        const message = `可能存在网络波动问题：${target}（${reason}），5 秒后进行第 ${attempt}/3 次请求`
        logger('warning', message)
        recordAttempt?.({ ...entry, status: previous, warning: true, error: message })
        await sleep(5000, undefined, { signal: stop })
        stop.throwIfAborted()
        let response
        try {
          response = await sendAgain()
        } catch {
          stop.throwIfAborted()
          statuses.push(0)
          continue
        }
        if (response.status() === 200) return response
        statuses.push(response.status())
        await response.dispose()
      }
      const error = new Error(`${target} 连续 3 次未返回 HTTP 200（${statuses.map(value => value || '未收到响应').join('、')}）`)
      recordAttempt?.({ ...entry, status: statuses.at(-1), error: error.message })
      onFailure(error)
      throw error
    },
  }
}
