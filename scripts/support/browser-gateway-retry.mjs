import { request as playwrightRequest } from '@playwright/test'

// Pause at response headers so Chrome sends the original request normally and
// existing response waiters see exactly one result, including after recovery.
export async function installPageGatewayRetry(page, policy, contextOptions = {}) {
  const session = await page.context().newCDPSession(page)
  const closed = new AbortController()
  const signal = policy.signal ? AbortSignal.any([policy.signal, closed.signal]) : closed.signal
  const stop = () => closed.abort()
  page.once('close', stop)
  page.once('crash', stop)

  async function paused({ requestId, request, responseStatusCode, responseHeaders = [] }) {
    let replayResponse
    let transport
    const closeTransport = () => transport?.dispose().catch(() => {})
    try {
      const { method, url } = request
      // Chrome resolves redirects and cache revalidation before exposing the final response.
      const redirects = [301, 302, 303, 307, 308].includes(responseStatusCode)
        && responseHeaders.some(({ name, value }) => name.toLowerCase() === 'location' && value)
      const revalidates = responseStatusCode === 304
        && Object.keys(request.headers).some(name => /^(if-none-match|if-modified-since)$/i.test(name))
      if (!signal.aborted && responseStatusCode && responseStatusCode !== 200
        && !redirects && !revalidates && !request.hasPostData && policy.matches({ method, url })) {
        replayResponse = await policy.retry({
          method, url, status: responseStatusCode, signal,
          sendAgain: async () => {
            signal.throwIfAborted()
            // Isolate Set-Cookie received by the replay. Chrome applies the final
            // response using the original fetch's credential mode.
            if (!transport) {
              const { ignoreHTTPSErrors, proxy, clientCertificates } = contextOptions
              transport = await playwrightRequest.newContext({ ignoreHTTPSErrors, proxy, clientCertificates })
              signal.addEventListener('abort', closeTransport, { once: true })
              signal.throwIfAborted()
            }
            const headers = { cookie: '' }
            for (const [key, value] of Object.entries(request.headers)) {
              if (!key.startsWith(':')) headers[key.toLowerCase()] = value
            }
            const options = { method, headers, maxRedirects: 0, maxRetries: 0, failOnStatusCode: false }
            return transport.fetch(url, options)
          },
        })
      }
      if (replayResponse && !signal.aborted) {
        const body = await replayResponse.body()
        // Playwright returns the decoded body, and CDP computes its length.
        const headers = replayResponse.headersArray().filter(({ name }) =>
          !/^(content-encoding|content-length|transfer-encoding|connection)$/i.test(name))
        await session.send('Fetch.fulfillRequest', {
          requestId, responseCode: replayResponse.status(),
          responseHeaders: headers, body: body.toString('base64'),
        })
        return
      }
    } catch (error) {
      if (!signal.aborted) policy.onFailure(error)
    } finally {
      if (replayResponse) await replayResponse.dispose().catch(() => {})
      signal.removeEventListener('abort', closeTransport)
      await closeTransport()
    }
    await session.send('Fetch.continueResponse', { requestId }).catch(() => {})
  }

  session.on('Fetch.requestPaused', paused)
  try {
    await session.send('Fetch.enable', {
      patterns: policy.urlPrefixes.flatMap(prefix => ['Fetch', 'XHR'].map(resourceType =>
        ({ resourceType, urlPattern: prefix + '*', requestStage: 'Response' }))),
    })
  } catch (error) {
    stop()
    page.off('close', stop)
    page.off('crash', stop)
    await session.detach().catch(() => {})
    throw error
  }
}
