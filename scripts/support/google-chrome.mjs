import { scaleTimeout } from './environment-timeouts.mjs'
import { chromium } from '@playwright/test'
import { currentRequestRetry } from './business-request-retry.mjs'
import { installDirectRequestRetry } from './direct-request-retry.mjs'
import { installPageGatewayRetry } from './browser-gateway-retry.mjs'

function assertChromeCanLaunch() {
  const isCodexMacSandbox = process.platform === 'darwin'
    && process.env.CODEX_SANDBOX === 'seatbelt'

  if (isCodexMacSandbox) {
    throw new Error(
      'Google Chrome cannot run inside the Codex macOS sandbox. '
      + 'Run this test command with sandbox_permissions="require_escalated".',
    )
  }
}

export async function launchGoogleChrome(options = {}) {
  assertChromeCanLaunch()
  const browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: scaleTimeout(60_000), ...options })
  const policy = currentRequestRetry()
  if (!policy) return browser

  const newContext = browser.newContext.bind(browser)
  browser.newContext = async options => {
    const context = await newContext(options)
    installDirectRequestRetry(context.request, policy, options?.baseURL)
    const ready = new WeakMap()
    function track(page) {
      if (!ready.has(page)) {
        const installed = installPageGatewayRetry(page, policy, options)
        installed.catch(error => {
          if (!page.isClosed() && !policy.signal.aborted) policy.onFailure(error)
        })
        ready.set(page, installed)
      }
      return ready.get(page)
    }
    // Playwright rethrows rejected promises returned by event handlers.
    // track already owns background setup errors and caches the result for newPage.
    context.on('page', page => { track(page) })
    const newPage = context.newPage.bind(context)
    context.newPage = async () => {
      const page = await newPage()
      await track(page)
      return page
    }
    return context
  }
  return browser
}
