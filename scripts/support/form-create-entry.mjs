import { warnFixedCopy } from './admin-locale.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { preserveMutationResponseBeforeNavigation, readResponseText } from './navigation-response-body.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

export const FORM_TYPE_LABEL = { 'zh-CN': '表格', 'zh-HK': '表格', 'en-US': 'Form' }

export async function createBlankForm(page, logger) {
  const card = page.locator('.option-card[role="button"]').filter({ has: page.locator('.arco-icon-file') })
  await flowExpect(card, '创建普通空白表单入口必须唯一').toHaveCount(1, { timeout: scaleTimeout(30_000) })
  await warnFixedCopy(page, logger, '创建空白表单入口', await card.locator('.option-card-title').innerText(),
    { 'zh-CN': '从空白表单开始', 'zh-HK': '從空白表格開始', 'en-US': 'Start from a blank form' })
  const origin = new URL(page.url()).origin
  const stopPreserving = await preserveMutationResponseBeforeNavigation(page, { origin, path: '/be/form' })
  try {
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.origin === origin && url.pathname.replace(/^\/api(?=\/)/, '') === '/be/form'
          && response.request().method() === 'POST'
      }, { timeout: scaleTimeout(30_000) }),
      clickWhenReady(card),
    ])
    flowExpect(response.ok(), '创建空白表单必须返回成功 HTTP 状态').toBe(true)
    const body = JSON.parse(await readResponseText(response))
    flowExpect(Number(body.code), '创建空白表单必须返回成功业务码').toBe(0)
    flowExpect(response.request().postDataJSON()?.ability, '普通空白表单创建请求不应配置活动能力').not.toBe('activity')
    const formId = String(body.data?.id ?? '').trim()
    flowExpect(formId, '创建响应必须返回独立的表单 ID').toMatch(/^[\w-]+$/)
    await page.waitForURL(url => url.origin === origin && url.pathname === '/form-activity/designer'
      && url.searchParams.get('id') === formId, { timeout: scaleTimeout(45_000) })
    return formId
  } finally {
    await stopPreserving()
  }
}
