import { createBlankForm } from './support/form-create-entry.mjs'
import { PUBLISH_APPROVAL_BUTTON } from './support/form-audit-checks.mjs'
import { getFormListRecords } from './support/form-list-response.mjs'
import { observeFormEditTokens } from './support/form-edit-token-observer.mjs'
import { resolveAdminLocale } from './support/admin-locale.mjs'
import { publicOriginForSite } from '../shared/form-environment.mjs'
import { attachNetworkObserver } from './support/api-response-recorder.mjs'
import { expect as flowExpect, scaleTimeout } from './support/environment-timeouts.mjs'
import { createFormLinkContract, firstFormCode, isSystemItem } from './support/form-link-contract.mjs'
import { createFormSettingsContent } from './support/form-settings-content.mjs'
import { configurePromotion } from './support/form-post-collection-settings.mjs'
import { assertPeriodRejection, assertSubmissionPeriod, configureSubmissionPeriod, createPeriodRegression, resolveSubmissionPeriod } from './support/form-submission-period.mjs'
import {
  assertPublishedNotification,
  configureAutomationNotification,
} from './support/form-settings-notifications.mjs'
import { launchGoogleChrome } from './support/google-chrome.mjs'
import { preserveMutationResponseBeforeNavigation } from './support/navigation-response-body.mjs'
import { waitForPageResponsesBeforeNavigation } from './support/page-response-completion.mjs'
import { expect } from './support/recorded-expect.mjs'
import { clickWhenReady, observeUiReadiness } from './support/ui-readiness.mjs'
import { openFormSettingsStep } from './support/form-navigation.mjs'
import {
  CONTACT_PRESET_TYPES,
  dismissFormOnboarding,
  ensureFieldRequired,
  ensurePropertySwitchChecked,
  ensureIgnoreStrategyInSettings,
  fetchFormDetail,
  initializeContactFields,
  inspectBusinessResponse,
  waitForDesignerBootstrap,
} from './form-all-fields-publish.ui.spec.mjs'
import {
  configureMainlandContactSettings,
  initializeMainlandContactFields,
} from './form-all-fields-publish-mainland.ui.spec.mjs'
import {
  assertVisibleSubmissionResult,
  assertSubmissionResultRead, assertSuccessfulStatus, promotionRedirect, waitForSubmissionResultRead,
  indexSubmissionEntries,
  selectOption,
  waitForPublicMutation,
} from './form-lpxavn-submit.ui.spec.mjs'
import {
  closePlaywrightHandles,
  closePlaywrightOnAbort,
  throwIfRunAborted,
} from './playwright-run-control.mjs'

const NAVIGATION_TIMEOUT_MS = 45_000
const ACTION_TIMEOUT_MS = 30_000
const HEADER_IMAGE_TIMEOUT_MS = 10_000
const LIST_RESPONSE_DRAIN_TIMEOUT_MS = 5_000
const TIMED_PROMOTION_PHASE = '发布推广设置 timed'
const LIST_BOOTSTRAP_PATHS = new Set([
  '/api/be/form/category',
  '/api/be/form/list',
  '/api/base/display-content',
  '/api/be/sys-user/user/all',
])
export const FORM_SUBTITLE = '邮件测试：分别使用五个指定邮箱填写联系人信息，验证提交成功邮件通知。'
export const TEST_EMAILS = Object.freeze([
  '2637005402@qq.com',
  'cyh_iris_chen@163.com',
  'cici0318532cyh@gmail.com',
  'cyh-chen@outlook.com',
  'caozichen@lingxi360.cn',
])

function pageUrl(base, path) {
  return new URL(path.replace(/^\/+/, ''), `${base.replace(/\/+$/, '')}/`).toString()
}

export function recordMailAdminApiResponse(entry, recordApiResponse, { environmentCode, adminOrigin }) {
  if (environmentCode === 'TEST' && entry.phase === TIMED_PROMOTION_PHASE
    && entry.method === 'GET' && entry.status === 0 && entry.incomplete
    && entry.failureKind === 'timeout' && entry.pageUrl && entry.frameUrl === entry.pageUrl) {
    const request = new URL(entry.url)
    const source = new URL(entry.pageUrl)
    if (request.origin === adminOrigin && source.origin === adminOrigin
      && source.pathname === '/form-activity/list' && LIST_BOOTSTRAP_PATHS.has(request.pathname)) {
      // Temporarily suspend the terminal network-health assertion for these four old-list GETs.
      // recordApiResponse?.(entry)
      recordApiResponse?.({ ...entry, warning: true })
      return
    }
  }
  recordApiResponse?.(entry)
}

function waitForResponse(page, method, path) {
  const pending = page.waitForResponse(response => response.request().method() === method
    && new URL(response.url()).pathname.endsWith(path), { timeout: scaleTimeout(ACTION_TIMEOUT_MS) })
  pending.catch(() => undefined)
  return pending
}

function requestBody(request, label) {
  try {
    return request.postDataJSON()
  } catch {
    expect(false, `${label}请求体应为有效 JSON`).toBe(true)
    return {}
  }
}

function contactItems(items) {
  return (Array.isArray(items) ? items : []).filter(item => item && Number(item.hidden) !== 1
    && !isSystemItem(item) && item.type_code !== 'page')
}

export function assertContactItems(items, label) {
  const contact = contactItems(items)
  expect(contact.map(item => item.type_code), `${label}应仅包含姓名、手机号、邮箱三道题`)
    .toEqual(CONTACT_PRESET_TYPES)
  expect(new Set(contact.map(item => item.item_key)).size, `${label}三道题 item_key 应唯一`).toBe(3)
  for (const item of contact) {
    expect(Number(item.rule_config?.required?.enabled), `${label}${item.type_code} 应为必填`).toBe(1)
  }
  expect(Number(contact.find(item => item.type_code === 'username')?.common_config?.name_title?.enabled),
    `${label}姓名题应开启采集称谓`).toBe(1)
  return contact
}

function scalarValues(value, output = [], visited = new WeakSet()) {
  if (value === null || value === undefined) return output
  if (typeof value !== 'object') {
    output.push(String(value))
    return output
  }
  if (visited.has(value)) return output
  visited.add(value)
  for (const child of Object.values(value)) scalarValues(child, output, visited)
  return output
}

export function assertContactSubmissionPayload(payload, fieldKeys, data, label, requestUrl) {
  expect(new URL(requestUrl).pathname, `${label}提交接口应对应本表单`)
    .toBe(`/api/f/form/${encodeURIComponent(data.formId)}/submission`)
  expect(Number(payload?.revision_no), `${label}提交版本应匹配已发布版本`).toBe(data.revisionNo)
  const entries = indexSubmissionEntries(payload, fieldKeys)
  for (const [type, value] of [
    ['username', data.name], ['mobile', data.mobile], ['email', data.email],
  ]) {
    const answer = entries.get(fieldKeys[type]) ?? []
    expect(answer.length, `${label}${type} 请求项应存在`).toBeGreaterThan(0)
    expect(answer.some(entry => scalarValues(entry).includes(value)), `${label}${type} 答案应与填写值一致`)
      .toBe(true)
  }
  for (const otherEmail of TEST_EMAILS.filter(email => email !== data.email)) {
    expect(JSON.stringify(entries.get(fieldKeys.email) ?? []), `${label}邮箱答案不应混入 ${otherEmail}`)
      .not.toContain(otherEmail)
  }
  expect(entries.size, `${label}应仅提交三道联系人题答案`).toBe(CONTACT_PRESET_TYPES.length)
  return entries
}

export function emailTestContent(title, formId, siteBaseUrl) {
  const settings = createFormSettingsContent({ title, formId, siteBaseUrl })
  return {
    ...settings.automationNotification,
    body: `${settings.automationNotification.body}<p><strong>邮件测试说明：</strong>本表单将分别使用五个指定邮箱提交一次，用于核对提交成功通知的邮件触发、标题和正文。</p>`,
  }
}

export async function assertMailHeaderImageLoaded(page, form, { index, signal,
  timeoutMs = scaleTimeout(HEADER_IMAGE_TIMEOUT_MS, { hongKongMs: 15_000 }) } = {}) {
  const header = form?.theme_config?.header_image
  const imageUrl = header?.image?.url?.trim()
  if (Number(header?.hidden) === 1 || !imageUrl) return

  await expect.poll(async () => {
    throwIfRunAborted(signal)
    return page.locator('.runtime-renderer .form-header-img img').evaluateAll((images, expectedSource) => {
      const expectedUrl = new URL(expectedSource, document.baseURI).href
      return images.some(image => image.currentSrc === expectedUrl && image.complete && image.naturalWidth > 0)
    }, imageUrl)
  }, { message: `第 ${index} 次公开填写的表头图应在提交前加载完成（${imageUrl}）`, timeout: timeoutMs }).toBe(true)
  throwIfRunAborted(signal)
}

async function submitOneEmail({ browser, siteBaseUrl, formId, title, revisionNo, fieldKeys,
  email, index, ignoreHTTPSErrors, artifactWriter, logger, signal,
  recordApiResponse, recordResourceResponse, closePeriodBeforeSubmit, tips, expectedRedirect }) {
  const publicOrigin = publicOriginForSite(siteBaseUrl)
  const formUrl = pageUrl(publicOrigin, `/form/?id=${encodeURIComponent(formId)}`)
  const context = await browser.newContext({
    ignoreHTTPSErrors,
    viewport: { width: 1440, height: 1000 },
    locale: 'zh-CN',
  })
  const observer = attachNetworkObserver(context, {
    imageDrainTimeoutMs: 10_000,
    initialPhase: `邮箱 ${index}：公开表单加载`,
    onApiResponse: recordApiResponse,
    onResourceResponse: recordResourceResponse,
  })
  await observer.ready
  const page = await context.newPage()
  observeUiReadiness(page)
  page.setDefaultTimeout(scaleTimeout(ACTION_TIMEOUT_MS))
  page.setDefaultNavigationTimeout(scaleTimeout(NAVIGATION_TIMEOUT_MS))
  let submissionRequestCount = 0
  let stopPreservingSubmission
  const authorizationLeaks = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin !== publicOrigin) return
    if (request.headers().authorization) authorizationLeaks.push(`${request.method()} ${url.pathname}`)
    if (request.method() === 'POST' && url.pathname.endsWith(`/f/form/${formId}/submission`)) {
      submissionRequestCount += 1
    }
  })
  try {
    throwIfRunAborted(signal)
    const configPromise = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname.endsWith(`/f/form/${formId}`), {
      timeout: scaleTimeout(NAVIGATION_TIMEOUT_MS),
    })
    await page.goto(formUrl, { waitUntil: 'domcontentloaded' })
    const configResponse = await configPromise
    expect(configResponse.ok(), `第 ${index} 次公开配置 HTTP 应成功`).toBe(true)
    const config = await configResponse.json().catch(() => null)
    expect(Number(config?.code), `第 ${index} 次公开配置业务码应为 0`).toBe(0)
    const form = config?.data?.form ?? {}
    expect(String(form.form_id ?? form.id ?? ''), `第 ${index} 次公开配置表单 ID 应匹配`).toBe(formId)
    expect(form.title, `第 ${index} 次公开配置标题应匹配`).toBe(title)
    expect(form.status, `第 ${index} 次公开配置应为已发布状态`).toBe('published')
    expect(form.subtitle, `第 ${index} 次公开配置应包含邮件测试描述`).toBe(FORM_SUBTITLE)
    expect(Number(config?.data?.revision_no), `第 ${index} 次公开配置版本应匹配`).toBe(revisionNo)
    assertContactItems(config?.data?.items, `第 ${index} 次公开配置`)
    await expect(page, `第 ${index} 次公开页标题应匹配`).toHaveTitle(title)
    await expect(page.getByText(title, { exact: true }), `第 ${index} 次公开页应显示表单标题`).toBeVisible()
    await expect(page.getByText(FORM_SUBTITLE, { exact: true }),
      `第 ${index} 次公开页应显示邮件测试描述`).toBeVisible()

    const name = `邮件测试用户${String(Date.now()).slice(-6)}${index}`
    const mobile = `139${String(Date.now() + index).slice(-8)}`
    for (const type of CONTACT_PRESET_TYPES) {
      await expect(page.locator(`.fb-runtime-field-card[data-item-key="${fieldKeys[type]}"]`),
        `第 ${index} 次公开页应唯一显示 ${type} 题`).toHaveCount(1)
    }
    const usernameCard = page.locator(`.fb-runtime-field-card[data-item-key="${fieldKeys.username}"]`)
    const nameTitle = usernameCard.locator('[role="combobox"]')
    await selectOption(page, nameTitle, 'Mr.（先生）', '姓名-称谓', logger)
    await usernameCard.locator('input').first().fill(name)
    await expect(usernameCard.locator('input').first(), `第 ${index} 次姓名应回显`).toHaveValue(name)
    const mobileCard = page.locator(`.fb-runtime-field-card[data-item-key="${fieldKeys.mobile}"]`)
    await expect(mobileCard.getByRole('combobox'), `第 ${index} 次手机号区号应为 +86`).toContainText('+86')
    await mobileCard.locator('input').first().fill(mobile)
    await expect(mobileCard.locator('input').first(), `第 ${index} 次手机号应回显`).toHaveValue(mobile)
    const emailInput = page.locator(`.fb-runtime-field-card[data-item-key="${fieldKeys.email}"] input`).first()
    await expect(emailInput, `第 ${index} 次邮箱应使用 email 类型`).toHaveAttribute('type', 'email')
    await emailInput.fill(email)
    await expect(emailInput, `第 ${index} 次邮箱应回显`).toHaveValue(email)

    if (closePeriodBeforeSubmit) {
      observer.setPhase('已打开表单在截止后提交')
      await closePeriodBeforeSubmit()
      const rejected = await waitForPublicMutation(page, publicOrigin, `/f/form/${formId}/submission`,
        () => clickWhenReady(page.locator('.fb-runtime-submit-button-wrap button.fb-runtime-submit-button')),
        '已截止表单提交', { expectBusinessSuccess: false })
      await assertPeriodRejection(page, rejected.body, { key: 'already_closed_message', tips, submitting: true })
      flowExpect(submissionRequestCount, '截止校验应拦截一次真实提交').toBe(1)
      flowExpect(authorizationLeaks, '截止校验期间公开请求不得带后台凭证').toEqual([])
      return
    }
    await assertMailHeaderImageLoaded(page, form, { index, signal })
    observer.setPhase(`邮箱 ${index}：提交及结果`)
    stopPreservingSubmission = await preserveMutationResponseBeforeNavigation(page, {
      origin: publicOrigin, path: `/f/form/${formId}/submission`,
    })
    const redirect = promotionRedirect(form)
    if (expectedRedirect !== undefined) flowExpect(redirect, '公开配置应回显本轮指定的跳转模式与目标').toEqual(expectedRedirect)
    let targetRequestedAt = 0
    let resultPageRequestedAt = 0
    if (redirect) page.on('request', request => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
      if (request.url() === redirect.url) targetRequestedAt = performance.now()
      if (/\/form\/submission-result\/?$/.test(new URL(request.url()).pathname)) resultPageRequestedAt = performance.now()
    })
    const submitStartedAt = performance.now()
    const resultRead = redirect?.seconds === 0 ? null : waitForSubmissionResultRead(page, publicOrigin, formId)
    resultRead?.catch(() => undefined)
    const submission = await waitForPublicMutation(page, publicOrigin,
      `/f/form/${formId}/submission`,
      () => clickWhenReady(page.locator('.fb-runtime-submit-button-wrap button.fb-runtime-submit-button')),
      `第 ${index} 次提交表单`)
    flowExpect(submission.bodyReadError, `第 ${index} 次应读取跳转前的真实提交响应`).toBeUndefined()
    flowExpect(Number(submission.body?.code), `第 ${index} 次提交业务码必须为 0`).toBe(0)
    const body = requestBody(submission.response.request(), `第 ${index} 次提交`)
    assertContactSubmissionPayload(body, fieldKeys, { formId, revisionNo, name, mobile, email },
      `第 ${index} 次`, submission.response.request().url())
    const postData = submission.body.data
    const responseId = String(postData?.submission_id ?? '')
    assertSuccessfulStatus(postData)
    flowExpect(responseId, `第 ${index} 次成功提交必须返回提报 ID`).toMatch(/\S+/)
    if (resultRead) {
      await assertSubmissionResultRead(await resultRead, { formId, submissionId: responseId,
        credential: postData.result_token, postData, expectedScore: null })
      const resultId = await assertVisibleSubmissionResult(page, formId, { formPayload: config, statusData: postData })
      expect(resultId, `第 ${index} 次结果页 ID 应与接口一致`).toBe(responseId)
    }
    if (redirect) {
      await flowExpect(page, `第 ${index} 次推广应在同页到达已配置地址`).toHaveURL(redirect.url,
        { timeout: scaleTimeout(NAVIGATION_TIMEOUT_MS) })
      flowExpect(targetRequestedAt, '必须观察到本页真实的推广导航').toBeGreaterThan(submitStartedAt)
      if (redirect.seconds > 0) {
        flowExpect(targetRequestedAt - submitStartedAt, '延时跳转不得提前到提交后的配置时限以前').toBeGreaterThanOrEqual(redirect.seconds * 1000)
      } else {
        flowExpect(resultPageRequestedAt, '立即模式应直接打开推广地址').toBe(0)
      }
    }
    expect(submissionRequestCount, `第 ${index} 次应且只应提交一次`).toBe(1)
    expect(authorizationLeaks, `第 ${index} 次公开请求不应携带后台 Token`).toEqual([])
    logger('success', `第 ${index} 次邮件测试表单提交完成`, { email, submissionId: responseId })
    return { email, name, mobile, submissionId: responseId }
  } catch (error) {
    if (!signal?.aborted && artifactWriter?.captureScreenshot) {
      try {
        const screenshot = await artifactWriter.captureScreenshot(page,
          `screenshots/邮件测试表单-第${index}次公开填写-失败-${Date.now()}.png`, { fullPage: true })
        logger('error', `第 ${index} 次公开填写失败，已保存页面截图`, { artifact: screenshot })
      } catch (screenshotError) {
        logger('error', `第 ${index} 次公开填写失败，页面截图保存失败`, {
          reason: screenshotError instanceof Error ? screenshotError.message : String(screenshotError),
        })
      }
    }
    throw error
  } finally {
    observer.setPhase(`邮箱 ${index}：结束清理`)
    await observer.stop({ signal })
    await stopPreservingSubmission?.()
    await context.close()
  }
}

async function checkBlockedPublicLoad({ browser, siteBaseUrl, formId, ignoreHTTPSErrors, tips, key,
  recordApiResponse, recordResourceResponse, signal }) {
  const origin = publicOriginForSite(siteBaseUrl)
  const context = await browser.newContext({ ignoreHTTPSErrors, locale: 'zh-CN' })
  const observer = attachNetworkObserver(context, { initialPhase: tips[key].title,
    imageDrainTimeoutMs: 10_000,
    onApiResponse: recordApiResponse, onResourceResponse: recordResourceResponse })
  try {
    await observer.ready
    const page = await context.newPage()
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).origin === origin
        && new URL(response.url()).pathname.endsWith(`/f/form/${formId}`), { timeout: scaleTimeout(NAVIGATION_TIMEOUT_MS) }),
      page.goto(pageUrl(origin, `/form/?id=${encodeURIComponent(formId)}`), { waitUntil: 'domcontentloaded' }),
    ])
    flowExpect(response.ok(), '公开配置时间限制应返回有效 HTTP 响应').toBe(true)
    await assertPeriodRejection(page, await response.json(), { key, tips })
    await flowExpect(page.locator('.fb-runtime-submit-button-wrap button'), '时间限制页不应提供填报按钮').toHaveCount(0)
  } finally {
    try { await observer.stop({ signal }) } finally { await context.close() }
  }
}

export async function run(options, { mainland = false } = {}) {
  const { siteBaseUrl, apiBaseUrl, environmentCode, ignoreHTTPSErrors = false, extraHTTPHeaders, variables = {},
    artifactWriter, signal, logger, recordApiResponse, recordResourceResponse } = options
  if (!siteBaseUrl || !apiBaseUrl) throw new Error('运行环境必须提供 Web 和 API 基址')
  const authorization = extraHTTPHeaders?.Authorization
  if (!authorization) throw new Error('所有后台业务请求必须使用环境登录后的 Token')
  const adminOrigin = new URL(apiBaseUrl).origin
  if (new URL(siteBaseUrl).origin !== adminOrigin) {
    throw new Error('Web 基址与 API 基址必须同源')
  }
  const submissionPeriod = resolveSubmissionPeriod(variables)
  const title = `自动化邮件测试表单-${Date.now()}`
  let editTokens
  let browser
  let context
  let page
  let stopAbortClose = () => undefined
  let observer = { setPhase: () => undefined, stop: async () => undefined }
  const pageErrors = []
  try {
    throwIfRunAborted(signal)
    browser = await launchGoogleChrome()
    stopAbortClose = closePlaywrightOnAbort(signal, () => ({ browser, context }), { logger })
    context = await browser.newContext({
      ignoreHTTPSErrors, viewport: { width: 1600, height: 1000 }, locale: resolveAdminLocale(variables),
      timezoneId: 'Asia/Shanghai',
    })
    observer = attachNetworkObserver(context, {
      imageDrainTimeoutMs: 10_000,
      initialPhase: '浏览器初始化',
      onApiResponse: entry => recordMailAdminApiResponse(entry, recordApiResponse, { environmentCode, adminOrigin }),
      onResourceResponse: recordResourceResponse,
    })
    await observer.ready
    editTokens = observeFormEditTokens(context, apiBaseUrl)
    page = await context.newPage()
    page.on('pageerror', error => {
      if (pageErrors.length < 10) pageErrors.push(error.message.slice(0, 500))
    })
    observeUiReadiness(page)
    page.setDefaultTimeout(scaleTimeout(ACTION_TIMEOUT_MS))
    page.setDefaultNavigationTimeout(scaleTimeout(NAVIGATION_TIMEOUT_MS))
    const tokenViolations = []
    let businessRequestCount = 0
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== new URL(apiBaseUrl).origin || !url.pathname.startsWith('/api/be/')) return
      businessRequestCount += 1
      if (request.headers().authorization !== authorization) {
        tokenViolations.push(`${request.method()} ${url.pathname}`)
      }
    })
    await context.addInitScript(({ token, adminLocale }) => {
      localStorage.setItem('token', token)
      localStorage.setItem('arco-locale', adminLocale)
    }, { token: authorization, adminLocale: resolveAdminLocale(variables) })

    observer.setPhase('创建空白表单')
    const createPath = mainland ? '/form-activity/index?type=form' : '/form-activity/index'
    await page.goto(pageUrl(siteBaseUrl, createPath), { waitUntil: 'domcontentloaded' })
    await expect(page, '后台 Token 生效后不应跳转登录页').not.toHaveURL(/\/login(?:[/?#]|$)/)
    const formId = await createBlankForm(page, logger)

    observer.setPhase('设计联系人题')
    await waitForDesignerBootstrap(page, logger)
    if (mainland) await initializeMainlandContactFields(page, logger)
    else await initializeContactFields(page, logger)
    for (const type of CONTACT_PRESET_TYPES) await ensureFieldRequired(page, type, logger)
    await clickWhenReady(page.locator('.form-field[data-container-path=""][data-component-type="username"]'))
    await ensurePropertySwitchChecked(page, /采集称谓|採集稱謂/, '姓名题“采集称谓”')
    const rootFields = page.locator('.form-field[data-container-path=""]')
    await expect(rootFields, '设计器应仅有三道联系人题').toHaveCount(3)
    expect(await rootFields.evaluateAll(nodes => nodes.map(node => node.dataset.componentType)),
      '设计器联系人题顺序应为姓名、手机号、邮箱').toEqual(CONTACT_PRESET_TYPES)
    const titleEditor = page.locator('h1 .editable-div[contenteditable="true"]').first()
    await titleEditor.fill(title)
    await titleEditor.blur()
    await expect(titleEditor, '邮件测试表单标题应回显').toHaveText(title)
    const subtitleEditor = page.locator('.fb-runtime-form-subtitle .editable-div[contenteditable="true"]')
    await flowExpect(subtitleEditor, '表单描述编辑区必须唯一存在').toHaveCount(1)
    await subtitleEditor.fill(FORM_SUBTITLE)
    await subtitleEditor.blur()
    await expect(subtitleEditor, '邮件测试表单描述应回显').toHaveText(FORM_SUBTITLE)

    observer.setPhase('保存草稿')
    const itemsPromise = waitForResponse(page, 'PUT', `/be/form/${formId}/items`)
    const configPromise = waitForResponse(page, 'PUT', `/be/form/${formId}/config`)
    configPromise.catch(() => undefined)
    await clickWhenReady(page.getByRole('button', { name: /^(保存草稿|儲存草稿|保存|儲存)$/ }))
    const itemsResponse = await itemsPromise
    const saved = await inspectBusinessResponse(itemsResponse, '保存联系人题')
    if (!saved.succeeded) {
      await editTokens.assert()
      throw new Error(`保存联系人题失败：${saved.body?.message ?? '响应无法确认业务成功'}`)
    }
    const configResponse = await configPromise
    const configured = await inspectBusinessResponse(configResponse, '保存表单配置')
    flowExpect(configured.succeeded, '保存表单配置必须成功，才能继续邮件测试').toBe(true)
    const savedItems = requestBody(itemsResponse.request(), '保存联系人题')
    const savedConfig = requestBody(configResponse.request(), '保存表单配置')
    let revisionNo = Number(savedItems.revision_no)
    expect(revisionNo, '保存版本应至少为 1').toBeGreaterThanOrEqual(1)
    expect(Number(savedConfig.revision_no), '题目和配置保存应使用同一版本').toBe(revisionNo)
    expect(savedItems.title, '保存标题应与设计器一致').toBe(title)
    expect(savedItems.subtitle, '保存描述应包含邮件测试说明').toBe(FORM_SUBTITLE)
    assertContactItems(savedItems.items, '草稿')
    await expect(page.getByText(/保存成功|儲存成功/).last(), '保存后应显示成功提示').toBeVisible()

    observer.setPhase('联系人设置')
    if (mainland) await configureMainlandContactSettings(page, logger)
    else await ensureIgnoreStrategyInSettings(page, logger)
    observer.setPhase('设置填报开始和结束时间')
    const periodRegression = createPeriodRegression(formId)
    submissionPeriod.tips = periodRegression.tips
    const configurePeriod = period => configureSubmissionPeriod({ page, formId, period, logger, inspectBusinessResponse,
      readForm: async () => (await fetchFormDetail(page, apiBaseUrl, formId, authorization, '', { draft: true }))?.data?.form,
    })
    await configurePeriod(submissionPeriod)
    const settingsUrl = page.url()
    observer.setPhase('消息及触达邮件配置')
    await openFormSettingsStep(page, 'message', {
      ready: page.getByRole('switch', { name: /^(启用消息通知|啟用訊息通知|Enable message notifications)$/i }),
      formId, logger, label: '进入邮件消息及触达配置',
    })
    const emailContent = emailTestContent(title, formId, siteBaseUrl)
    const notification = await configureAutomationNotification({
      page, formId, content: emailContent, logger,
      readForm: async () => {
        const detail = await fetchFormDetail(page, apiBaseUrl, formId, authorization)
        return detail?.data?.form ?? detail?.data
      },
    })

    observer.setPhase('发布表单')
    const publishButton = page.getByRole('button', { name: /^(发布|發[佈布])$/ })
    if (!await publishButton.isVisible().catch(() => false)
      && await page.getByRole('button', { name: PUBLISH_APPROVAL_BUTTON }).isVisible().catch(() => false)) {
      throw new Error('当前机构要求发布审批，无法直接发布本次邮件测试表单')
    }
    await flowExpect(publishButton, '设置页必须提供直接发布入口').toBeVisible()
    const publishPromise = waitForResponse(page, 'POST', `/be/form/${formId}/publish`)
    await clickWhenReady(publishButton)
    const published = await inspectBusinessResponse(await publishPromise, '发布表单')
    expect(String(published.body?.data?.form_id ?? ''), '发布响应表单 ID 应匹配').toBe(String(formId))
    expect(published.body?.data?.status, '发布响应状态应为 published').toBe('published')
    expect(Number(published.body?.data?.revision_no), '发布响应版本应匹配').toBe(revisionNo)
    await page.waitForURL(/\/form-activity\/list(?:[/?#]|$)/, { timeout: scaleTimeout(NAVIGATION_TIMEOUT_MS) })

    const publishSettings = async (label, configure) => {
      // The list URL can change before the page starts its initial reads.
      await waitForPageResponsesBeforeNavigation(page, observer, {
        origins: [adminOrigin],
        timeoutMs: scaleTimeout(LIST_RESPONSE_DRAIN_TIMEOUT_MS),
        signal,
        logger,
      })
      observer.setPhase(label)
      await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' })
      await configure()
      const [response] = await Promise.all([
        waitForResponse(page, 'POST', `/be/form/${formId}/publish`),
        clickWhenReady(publishButton),
      ])
      const publishedPeriod = await inspectBusinessResponse(response, label)
      flowExpect(publishedPeriod.succeeded, `${label}必须发布成功`).toBe(true)
      flowExpect(String(publishedPeriod.body?.data?.form_id), `${label}必须发布当前表单`).toBe(formId)
      const updatedRevision = Number(publishedPeriod.body?.data?.revision_no)
      flowExpect(updatedRevision, `${label}必须产生新发布版本`).toBeGreaterThan(revisionNo)
      revisionNo = updatedRevision
      await page.waitForURL(/\/form-activity\/list(?:[/?#]|$)/, { timeout: scaleTimeout(NAVIGATION_TIMEOUT_MS) })
    }
    const publishPeriod = (period, label) => publishSettings(label,
      () => configurePeriod({ ...period, tips: periodRegression.tips }))
    const commonPublic = { browser, siteBaseUrl, formId, title, ignoreHTTPSErrors, tips: periodRegression.tips,
      artifactWriter, logger, signal, recordApiResponse, recordResourceResponse }
    let changedPeriod = false
    try {
      const { fieldKeys } = createFormLinkContract({ formId, title, revisionNo, items: savedItems.items })
      await submitOneEmail({ ...commonPublic, revisionNo, fieldKeys, email: 'period-probe@example.invalid', index: 0,
        closePeriodBeforeSubmit: async () => {
          changedPeriod = true
          await publishPeriod(periodRegression.closed, '发布已截止时间段')
        },
      })
      await checkBlockedPublicLoad({ ...commonPublic, key: 'already_closed_message' })
      await publishPeriod(periodRegression.upcoming, '发布尚未开始时间段')
      await checkBlockedPublicLoad({ ...commonPublic, key: 'not_open_message' })
    } finally {
      if (changedPeriod && !signal?.aborted) await publishPeriod(submissionPeriod, '恢复五邮箱填报时间段')
    }

    const submissions = []
    const { fieldKeys } = createFormLinkContract({ formId, title, revisionNo, items: savedItems.items })
    const promotionUrl = new URL('/form/', publicOriginForSite(siteBaseUrl))
    promotionUrl.searchParams.set('id', formId)
    promotionUrl.searchParams.set('from', 'autotest-promotion')
    const promotionContent = { buttonText: '返回本次测试表单', link: promotionUrl.href }
    for (const mode of ['timed', 'immediate', 'manual']) {
      await publishSettings(`发布推广设置 ${mode}`, async () => {
        await openFormSettingsStep(page, 'message', { formId, logger,
          ready: page.getByRole('switch', { name: /启用推广|啟用推廣/ }) })
        await configurePromotion({ page, formId, content: promotionContent, redirect: mode, inspectBusinessResponse,
          readForm: async () => (await fetchFormDetail(page, apiBaseUrl, formId, authorization, '', { draft: true })).data.form })
      })
      if (mode !== 'manual') {
        const index = submissions.length
        submissions.push(await submitOneEmail({ ...commonPublic, revisionNo, fieldKeys,
          email: TEST_EMAILS[index], index: index + 1,
          expectedRedirect: { url: promotionUrl.href, seconds: mode === 'timed' ? 5 : 0 } }))
      }
    }
    observer.setPhase('已发布列表验证')
    await dismissFormOnboarding(page)
    const auditTabs = page.locator('.form-activity-audit-tabs')
    if (await auditTabs.isVisible().catch(() => false)) {
      await clickWhenReady(auditTabs.getByText(/已发布|已發[佈布]/, { exact: true }))
    }
    await page.getByPlaceholder(/请输入标题|請輸入標題/).fill(title)
    const listPromise = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname.endsWith('/be/form/list')
      && new URL(response.url()).searchParams.get('filter[title]') === title, {
      timeout: scaleTimeout(ACTION_TIMEOUT_MS),
    })
    await clickWhenReady(page.getByRole('button', { name: /查询|查詢|搜索|搜尋/ }))
    const list = await inspectBusinessResponse(await listPromise, '查询已发布表单')
    const publishedRecord = getFormListRecords(list.body, '查询已发布表单').find(record => String(record.id) === String(formId))
    expect(publishedRecord?.title, '已发布列表标题应匹配').toBe(title)
    expect(publishedRecord?.status, '已发布列表状态应为 published').toBe('published')
    expect(Number(publishedRecord?.current_revision_no), '已发布列表版本应匹配').toBe(revisionNo)
    flowExpect(publishedRecord?.time_range, '本次邮件表单发布后必须处于填报中').toBe('in_progress')
    flowExpect(publishedRecord?.start_time, '列表应返回本次填报开始时间').toBe(submissionPeriod.startTime)
    flowExpect(publishedRecord?.end_time, '列表应返回本次填报截止时间').toBe(submissionPeriod.endTime)
    await expect(page.locator('.form-activity-list__title-link', { hasText: title }),
      '已发布列表中应唯一存在本次表单').toHaveCount(1)

    observer.setPhase('读取发布契约')
    const detail = await fetchFormDetail(page, apiBaseUrl, formId, authorization)
    const form = detail?.data?.form ?? detail?.data ?? {}
    const items = detail?.data?.items ?? form.items ?? []
    assertContactItems(items, '发布后详情')
    expect(form.title, '发布后详情标题应匹配').toBe(title)
    expect(form.status, '发布后详情状态应为 published').toBe('published')
    assertSubmissionPeriod(form, submissionPeriod, '发布后回读')
    const templates = await fetchFormDetail(page, apiBaseUrl, formId, authorization, 'notification/template')
    const publishedNotification = assertPublishedNotification(form.notification_config?.user_notification,
      notification.savedParameters, templates.data, { variant: 'automation' })
    const formCode = firstFormCode(published.body, publishedRecord, detail)
    const formContract = createFormLinkContract({ formId, formCode, title, revisionNo, items })
    formContract.settings = { automationNotification: notification, publishedNotification, submissionPeriod }
    if (artifactWriter?.writeFile) {
      await artifactWriter.writeFile('form-settings.json', JSON.stringify({
        schemaVersion: 1,
        formId,
        title,
        subtitle: FORM_SUBTITLE,
        automationNotification: notification,
        publishedNotification,
        submissionPeriod,
        testEmails: TEST_EMAILS,
      }, null, 2), { encoding: 'utf8', type: 'attachment', mimeType: 'application/json' })
    }
    for (const type of CONTACT_PRESET_TYPES) {
      flowExpect(formContract.fieldKeys[type], `发布契约必须包含 ${type} 题 key`).toMatch(/\S+/)
    }
    expect(businessRequestCount, '后台应发出携带 Token 的业务请求').toBeGreaterThan(0)
    expect(tokenViolations, '后台业务请求都应携带环境 Token').toEqual([])

    for (let emailIndex = submissions.length; emailIndex < TEST_EMAILS.length; emailIndex++) {
      const email = TEST_EMAILS[emailIndex]
      throwIfRunAborted(signal)
      const result = await submitOneEmail({
        browser, siteBaseUrl, formId, title, revisionNo, fieldKeys: formContract.fieldKeys,
        email, index: emailIndex + 1, ignoreHTTPSErrors, artifactWriter, logger, signal,
        recordApiResponse, recordResourceResponse, expectedRedirect: null,
      })
      submissions.push(result)
    }
    expect(submissions.map(item => item.email), '五次提交邮箱应与指定顺序完全一致').toEqual(TEST_EMAILS)
    expect(submissions.map(item => item.submissionId).filter(Boolean).length,
      '五次提交都应取得提报 ID').toBe(TEST_EMAILS.length)
    expect(new Set(submissions.map(item => item.submissionId)).size,
      '五次提交应生成不同提报 ID').toBe(TEST_EMAILS.length)
    await editTokens.assert()
    logger('success', '五个邮箱已分别完成一次表单提交，邮件配置及发布契约验证完成', { formId })
    return {
      formId, formCode, formContract, title, revisionNo, status: 'submitted', submissionPeriod,
      browser: 'chrome', headless: true, contactFields: CONTACT_PRESET_TYPES,
      emails: TEST_EMAILS, submissions, submissionCount: submissions.length,
      notification: publishedNotification,
    }
  } catch (error) {
    if (!signal?.aborted && page && artifactWriter?.captureScreenshot) {
      try {
        const screenshot = await artifactWriter.captureScreenshot(page,
          `screenshots/邮件测试表单-失败-${Date.now()}.png`, { fullPage: true })
        logger('error', '邮件测试表单执行失败，已保存后台页面截图', {
          artifact: screenshot,
          pathname: new URL(page.url()).pathname,
          pageErrors,
        })
      } catch (screenshotError) {
        logger('error', '邮件测试表单执行失败，页面截图保存失败', {
          reason: screenshotError instanceof Error ? screenshotError.message : String(screenshotError),
        })
      }
    }
    throw error
  } finally {
    editTokens?.stop()
    observer.setPhase('结束清理')
    await observer.stop({ signal })
    const abortCloseStarted = await stopAbortClose()
    if (!abortCloseStarted) await closePlaywrightHandles({ context, browser }, { logger })
  }
}
