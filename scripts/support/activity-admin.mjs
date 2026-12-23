import { launchGoogleChrome } from './google-chrome.mjs'
import { closePlaywrightHandles, closePlaywrightOnAbort, throwIfRunAborted } from '../playwright-run-control.mjs'
import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { attachNetworkObserver } from './api-response-recorder.mjs'
import { waitForPageResponsesBeforeNavigation } from './page-response-completion.mjs'
import { observeUiReadiness } from './ui-readiness.mjs'

export function check(actual, expected, label) {
  expect(actual, label).toEqual(expected)
  flowExpect(actual, label).toEqual(expected)
}

export function parameter(variables, key) {
  const raw = variables[key]
  if (!raw) throw new Error(`缺少 ${key}，请传入对应的上游脚本输出`)
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

export function requireActivityEnvironment({ siteBaseUrl, apiBaseUrl, environmentCode, extraHTTPHeaders }) {
  const site = new URL(siteBaseUrl)
  if (!['TEST', 'HK_PROD'].includes(environmentCode) || site.hostname.endsWith('.lingxi360.com')
    || new URL(apiBaseUrl).origin !== site.origin || !extraHTTPHeaders?.Authorization) {
    throw new Error('活动管理需要香港版同源后台及登录凭据')
  }
}

function adminRequests(context, options, formId) {
  const base = `${options.apiBaseUrl.replace(/\/$/, '')}/be`
  const send = async (method, path, data) => {
    throwIfRunAborted(options.signal)
    const response = await context.request.fetch(`${base}${path}`, {
      method, headers: { Authorization: options.extraHTTPHeaders.Authorization },
      data, maxRedirects: 0, maxRetries: method === 'GET' ? 1 : 0, timeout: scaleTimeout(30000),
    })
    return response
  }
  const request = async (path, data, expectedCode = 0, method = data ? 'POST' : 'GET') => {
    const response = await send(method, path, data)
    check(response.ok(), true, `管理端 ${path} HTTP 成功`)
    const body = await response.json()
    check(Number(body.code), expectedCode, `管理端 ${path} 业务码`)
    return body.data
  }
  const read = (path = '') => request(`/form/${formId}${path}`)
  return { request, read, send }
}

export async function runActivityAdmin(options, input, label, execute) {
  const { siteBaseUrl, apiBaseUrl, signal, artifactWriter, logger = () => {}, ignoreHTTPSErrors, extraHTTPHeaders } = options
  const locale = input.activity.adminLocale
  throwIfRunAborted(signal)
  const browser = await launchGoogleChrome()
  const stop = closePlaywrightOnAbort(signal, () => ({ browser }), { logger })
  let observer
  let page
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors, locale, timezoneId: 'Asia/Hong_Kong', viewport: { width: 1680, height: 1050 } })
    observer = attachNetworkObserver(context, { initialPhase: label,
      onApiResponse: options.recordApiResponse, onResourceResponse: options.recordResourceResponse })
    await observer.ready
    await context.addInitScript(({ origin, token, locale }) => {
      if (location.origin !== origin) return
      localStorage.setItem('token', token)
      localStorage.setItem('arco-locale', locale)
    }, { origin: new URL(siteBaseUrl).origin, token: extraHTTPHeaders.Authorization, locale })
    page = await context.newPage()
    observeUiReadiness(page)
    page.setDefaultTimeout(scaleTimeout(15000))
    page.setDefaultNavigationTimeout(scaleTimeout(60000))
    const output = await execute({ ...input, ...adminRequests(context, options, input.activity.formId), browser, options, observer,
      page, siteBaseUrl, apiBaseUrl, signal, artifactWriter, logger, check })
    await waitForPageResponsesBeforeNavigation(page, observer, { origins: [new URL(siteBaseUrl).origin], signal, logger })
    logger('success', label + '校验完成', { activityCode: input.activity.activityCode,
      ...(output.enrollmentIds ? { activeCount: output.enrollmentIds.length } : {}) })
    return output
  } catch (error) {
    if (page && artifactWriter && !signal?.aborted) {
      const artifact = await artifactWriter.captureScreenshot(page, `screenshots/${label}-${Date.now()}.png`,
        { fullPage: true, animations: 'disabled' }).catch(() => undefined)
      logger('error', label + '校验失败', { artifact })
    }
    throw error
  } finally {
    try { await observer?.stop({ signal }) } finally {
      if (!await stop()) await closePlaywrightHandles({ browser }, { logger })
    }
  }
}
