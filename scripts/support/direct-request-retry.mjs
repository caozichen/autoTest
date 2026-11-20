// Match the effective request URL, including Playwright's params option, so
// a failing redirect destination cannot cause a replay of the original chain.
function effectiveUrl(input, params, baseURL) {
  const raw = typeof input === 'string' ? input : input.url()
  const url = new URL(raw, baseURL)
  if (typeof params === 'string' || params instanceof URLSearchParams) {
    if (params.toString()) url.search = params.toString()
  } else if (params) {
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.append(name, String(value))
    }
  }
  url.hash = ''
  return url.href
}

export function installDirectRequestRetry(api, policy, baseURL) {
  const fetch = api.fetch.bind(api)
  api.fetch = async (input, options = {}) => {
    const request = typeof input === 'string' ? undefined : input
    const method = (options.method || request?.method() || 'GET').toUpperCase()
    let url
    try {
      url = effectiveUrl(input, options.params, baseURL)
    } catch {
      return fetch(input, options)
    }
    const headers = options.headers ?? request?.headers()
    if (!policy.matches({ url, method, headers })) return fetch(input, options)
    const response = await fetch(input, { ...options, failOnStatusCode: false })
    const status = response.status()
    if (status === 200) return response
    if (response.url() !== url) {
      if (options.failOnStatusCode && (status < 200 || status >= 400)) {
        const message = `${status} ${response.statusText()}`
        await response.dispose()
        throw new Error(message)
      }
      return response
    }
    await response.dispose()
    return policy.retry({
      url, method, status,
      sendAgain: () => fetch(input, { ...options, failOnStatusCode: false, maxRedirects: 0, maxRetries: 0 }),
    })
  }
  return fetch
}
