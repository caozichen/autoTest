import { randomUUID } from 'node:crypto'
import { request as playwrightRequest } from '@playwright/test'
import { attachNetworkObserver } from './api-response-recorder.mjs'
import { resolveAdminLocale } from './admin-locale.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { launchGoogleChrome } from './google-chrome.mjs'
import { expect } from './recorded-expect.mjs'
import { buildAdminApiPath } from './submission-detail-fields.mjs'
import { createSubmissionWorkflowFixture, supportsSubmissionWorkflow } from './submission-workflow-fixture.mjs'
import { clickWhenReady, observeUiReadiness } from './ui-readiness.mjs'
import { closePlaywrightHandles, closePlaywrightOnAbort, throwIfRunAborted } from '../playwright-run-control.mjs'

const PAGE_SIZE = 20
const SAMPLE_COUNT = PAGE_SIZE + 2
const FIELD_KEY = 'feedback_read_sample'
const SAMPLE_ITEMS = [{ item_key: FIELD_KEY, type_code: 'input', label: '标读样本' }]
const UNREAD_FILTER = 'filter[submission_unread_only]'
const SOURCE_FILTER = 'filter[source]'
const UNREAD_ONLY = /^(?:[仅僅]查看未[读讀]|View unread only)$/
const VIEW_ALL = /^(?:查看全部|View all)$/
const MARK_ALL = /^(?:全部[标標][为為]已[读讀]|Mark all as read)$/
const CANCEL = /^(?:取消|Cancel)$/
const CONFIRM = /^(?:[确確][认認]|Confirm)$/
const MARK_ALL_SCOPE = /(?:有权查看.*其他分页.*不符合当前筛选条件|有權查看.*其他分頁.*不符合目前篩選條件|permission to view.*other pages.*excluded by the current filters)/i
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function sameEndpoint(request, endpoint) {
  const url = new URL(request.url())
  return url.origin === endpoint.origin && url.pathname === endpoint.pathname
}

function submissionEndpoint(api, formId) {
  return new URL(buildAdminApiPath(api.pathname, `be/form/${encodeURIComponent(formId)}/submission`), api.origin)
}

function waitForList(page, endpoint, { unreadOnly = false, source = '' } = {}) {
  const pending = page.waitForResponse(response => {
    const request = response.request()
    if (request.method() !== 'GET' || !sameEndpoint(request, endpoint)) return false
    const query = new URL(request.url()).searchParams
    return Number(query.get('per_page')) === PAGE_SIZE
      && Number(query.get('page') ?? 1) === 1
      && (query.get(UNREAD_FILTER) ?? '') === (unreadOnly ? '1' : '')
      && (query.get(SOURCE_FILTER) ?? '') === source
  }, { timeout: scaleTimeout(30_000) })
  pending.catch(() => undefined)
  return pending
}

async function read(response, label) {
  flowExpect(response.ok(), `${label}的 HTTP 状态应成功`).toBe(true)
  const body = await response.json()
  flowExpect(Number(body.code), `${label}的业务码应为 0`).toBe(0)
  return body.data
}

async function readList(request, endpoint, page, unreadOnly, headers) {
  const url = new URL(endpoint)
  url.searchParams.set('page', String(page))
  url.searchParams.set('per_page', String(PAGE_SIZE))
  if (unreadOnly) url.searchParams.set(UNREAD_FILTER, '1')
  return read(await request.get(url.toString(), { headers, timeout: scaleTimeout(30_000) }), `独立回读列表第 ${page} 页`)
}

function readCount(page) {
  return page.locator('.reply-read-toolbar').getByRole('status')
}

function unreadLabel(count) {
  return new RegExp(`^${count}\\s*(?:[条條]未[读讀]|unread)$`, 'i')
}

async function openMarkAll(page, markAll) {
  await clickWhenReady(markAll)
  const dialog = page.locator('.arco-modal:visible').filter({ has: page.getByText(MARK_ALL) })
  await flowExpect(dialog, '全部标为已读应显示确认窗口').toBeVisible()
  await expect(dialog, '确认窗口应说明权限、跨页与当前筛选之外的范围').toContainText(MARK_ALL_SCOPE)
  return dialog
}

export async function checkSubmissionReadState({ siteBaseUrl, apiBaseUrl, environmentCode, variables = {}, extraHTTPHeaders,
  ignoreHTTPSErrors = false, signal, logger = () => {}, recordApiResponse, recordResourceResponse,
  artifactWriter, captureFailureScreenshot = true }) {
  const environment = { environmentCode, siteBaseUrl, apiBaseUrl }
  if (!supportsSubmissionWorkflow(environment)) {
    throw new Error('反馈未读专项需要 TEST、CN_PROD 或 HK_PROD 对应的同源后台 Web 与 /api 地址')
  }
  const site = new URL(siteBaseUrl)
  const api = new URL(apiBaseUrl)
  const authorization = extraHTTPHeaders?.Authorization
  if (!authorization) throw new Error('反馈未读专项需要环境登录 Token')
  const locale = resolveAdminLocale(variables)
  const headers = { Authorization: authorization, language: locale.replace('-', '_') }
  const title = `AutoTest 反馈未读 ${randomUUID().slice(0, 8)}`

  throwIfRunAborted(signal)
  const browser = await launchGoogleChrome()
  let context
  let page
  let fixture
  let controlFixture
  let fixtureRequest
  let observer
  let failed = false
  let stopAbortClose = () => false
  try {
    stopAbortClose = closePlaywrightOnAbort(signal, () => ({ browser, context }), { logger })
    context = await browser.newContext({ ignoreHTTPSErrors, locale, viewport: { width: 1440, height: 960 } })
    await context.addInitScript(({ origin, token, adminLocale }) => {
      if (location.origin === origin) {
        localStorage.setItem('token', token)
        localStorage.setItem('arco-locale', adminLocale)
      }
    }, { origin: site.origin, token: authorization, adminLocale: locale })

    fixtureRequest = await playwrightRequest.newContext({ ignoreHTTPSErrors, extraHTTPHeaders: headers })
    const fixtureOptions = { ...environment, request: fixtureRequest, headers, signal, logger, items: SAMPLE_ITEMS }
    fixture = await createSubmissionWorkflowFixture({ ...fixtureOptions, title })
    const { formId } = fixture
    logger('info', '创建并发布反馈未读专项表单', { formId, sampleCount: SAMPLE_COUNT })
    const submissionIds = []
    for (let index = 1; index <= SAMPLE_COUNT; index += 1) {
      const submissionId = await fixture.submitAnswer({ answers: { [FIELD_KEY]: `样本 ${index}` } })
      submissionIds.push(submissionId)
    }
    flowExpect(new Set(submissionIds).size, '专项表单应写入全部独立样本').toBe(SAMPLE_COUNT)

    controlFixture = await createSubmissionWorkflowFixture({ ...fixtureOptions, title: `${title} 对照` })
    const controlSubmissionId = await controlFixture.submitAnswer({ answers: { [FIELD_KEY]: '跨表对照样本' } })
    const controlEndpoint = submissionEndpoint(api, controlFixture.formId)
    const controlBefore = await readList(context.request, controlEndpoint, 1, false, headers)
    expect(controlBefore.unread_count, '对照表单初始应有一条未读').toBe(1)
    expect(controlBefore.list.map(record => [String(record.id), record.is_read]), '对照表单应只有本次创建的未读反馈')
      .toEqual([[controlSubmissionId, false]])

    const endpoint = submissionEndpoint(api, formId)
    const initialPages = await Promise.all([1, 2].map(number => readList(context.request, endpoint, number, false, headers)))
    flowExpect(initialPages[1].list, '专项表单应有第二页反馈').toHaveLength(2)
    const originalRows = initialPages.flatMap(result => result.list)
    flowExpect(originalRows.map(record => String(record.id)).sort(), '标读前两页应正好包含本次生成的样本')
      .toEqual(submissionIds.slice().sort())
    expect(originalRows.every(record => record.is_read === false), '新建反馈初始应为未读').toBe(true)
    const oldestId = submissionIds[0]
    const newestId = submissionIds.at(-1)
    const seed = initialPages[1].list.find(record => ![oldestId, newestId].includes(String(record.id)))
    flowExpect(seed, '第二页应有最早和最新反馈之外的已读准备样本').toBeTruthy()
    const singleReadUrl = `${endpoint}/${encodeURIComponent(seed.id)}/read`
    const seeded = await read(await context.request.put(singleReadUrl, { headers, timeout: scaleTimeout(30_000) }), '准备一条已读样本')
    expect(seeded.unread_count, '单条标读后未读总数应减少 1').toBe(SAMPLE_COUNT - 1)
    const readSeed = (await readList(context.request, endpoint, 2, false, headers)).list
      .find(record => String(record.id) === String(seed.id))
    flowExpect(readSeed, '第二页应保留单条标读的样本').toBeTruthy()
    expect(readSeed.is_read, '已读样本需要持久化').toBe(true)
    expect(readSeed.updated_at, '单条标读应保留反馈编辑时间').toBe(seed.updated_at)

    observer = attachNetworkObserver(context, {
      initialPhase: '反馈未读列表',
      onApiResponse: ({ responseBody, requestBody, ...entry }) => recordApiResponse?.(entry),
      onResourceResponse: recordResourceResponse,
    })
    await observer.ready
    page = await context.newPage()
    page.setDefaultTimeout(scaleTimeout(30_000))
    page.setDefaultNavigationTimeout(scaleTimeout(45_000))
    observeUiReadiness(page)

    const markAllEndpoint = new URL(`${endpoint}/read/all`)
    const markRequests = []
    const unexpectedWrites = []
    let confirming = false
    const apiPrefix = `${api.pathname.replace(/\/+$/, '')}/`
    await page.route(url => url.origin === api.origin && url.pathname.startsWith(apiPrefix), route => {
      const request = route.request()
      const url = new URL(request.url())
      if (!WRITE_METHODS.has(request.method())) return route.fallback()
      if (confirming && request.method() === 'PUT' && sameEndpoint(request, markAllEndpoint)
        && !url.search && request.postData() === null && request.headers().authorization === authorization) {
        markRequests.push(request)
        confirming = false
        return route.fallback()
      }
      unexpectedWrites.push(`${request.method()} ${url.pathname}`)
      return route.abort('blockedbyclient')
    })

    const listUrl = new URL('/form-activity/submission/preview', site)
    listUrl.searchParams.set('id', formId)
    listUrl.searchParams.set('tab', 'reply')
    const initialResponse = waitForList(page, endpoint)
    await page.goto(listUrl.toString(), { waitUntil: 'domcontentloaded' })
    const initial = await read(await initialResponse, '初次打开反馈列表')
    expect(initial.meta.total, '全部模式应返回已读和未读样本').toBe(SAMPLE_COUNT)
    expect(initial.unread_count, '列表应回传表单范围的未读总数').toBe(SAMPLE_COUNT - 1)
    await expect(readCount(page), '列表应显示表单未读总数').toHaveText(unreadLabel(SAMPLE_COUNT - 1))

    const unreadResponse = waitForList(page, endpoint, { unreadOnly: true })
    await clickWhenReady(page.getByRole('button', { name: UNREAD_ONLY }))
    const unread = await read(await unreadResponse, '切换为仅查看未读')
    expect(unread.meta.total, '仅未读筛选应排除已读样本').toBe(SAMPLE_COUNT - 1)
    expect(unread.list.every(record => record.is_read === false), '仅未读第一页返回的反馈均应为未读').toBe(true)
    const unreadSecondPage = await readList(context.request, endpoint, 2, true, headers)
    expect(unreadSecondPage.list.map(record => record.is_read), '未读反馈应跨越第二页').toEqual([false])
    await expect(page.getByRole('button', { name: VIEW_ALL }), '切换后应可返回全部反馈').toBeVisible()

    observer.setPhase('按来源筛选后批量标读')
    const filteredUrl = new URL(listUrl)
    filteredUrl.searchParams.set(UNREAD_FILTER, '1')
    filteredUrl.searchParams.set(SOURCE_FILTER, 'client')
    const filteredResponse = waitForList(page, endpoint, { unreadOnly: true, source: 'client' })
    await page.goto(filteredUrl.toString(), { waitUntil: 'domcontentloaded' })
    const filtered = await read(await filteredResponse, '按公开提交来源筛选')
    expect(filtered.list, '公开提交来源筛选应排除本次后台创建的反馈').toEqual([])
    expect(filtered.unread_count, '来源筛选应保留表单未读总数').toBe(SAMPLE_COUNT - 1)

    const markAll = page.getByRole('button', { name: MARK_ALL })
    let dialog = await openMarkAll(page, markAll)
    await clickWhenReady(dialog.getByRole('button', { name: CANCEL }))
    await expect(dialog, '取消后确认窗口应关闭').toBeHidden()
    expect(markRequests, '取消确认不得发送批量标读请求').toHaveLength(0)
    await expect(readCount(page), '取消后未读计数应保持').toHaveText(unreadLabel(SAMPLE_COUNT - 1))

    dialog = await openMarkAll(page, markAll)
    const markResponse = page.waitForResponse(response => response.request().method() === 'PUT'
      && sameEndpoint(response.request(), markAllEndpoint), { timeout: scaleTimeout(30_000) })
    markResponse.catch(() => undefined)
    confirming = true
    await clickWhenReady(dialog.getByRole('button', { name: CONFIRM }))
    const marked = await read(await markResponse, '确认批量标读')
    expect(marked.unread_count, '批量标读响应应返回零未读').toBe(0)
    await expect(readCount(page), '页面应刷新为零未读').toHaveText(unreadLabel(0))
    await expect(markAll, '没有未读时应禁用批量标读').toBeDisabled()

    const allResponse = waitForList(page, endpoint, { source: 'client' })
    await clickWhenReady(page.getByRole('button', { name: VIEW_ALL }))
    const allFiltered = await read(await allResponse, '关闭仅未读筛选')
    expect(allFiltered.list, '切回全部仍应应用来源筛选').toEqual([])
    await expect(page.getByRole('button', { name: UNREAD_ONLY }), '全部反馈模式应可重新打开未读筛选').toBeVisible()

    observer.setPhase('独立验证标读持久化')
    const after = (await Promise.all([1, 2].map(number => readList(context.request, endpoint, number, false, headers))))
      .flatMap(result => result.list)
    expect(after.map(record => String(record.id)).sort(), '批量标读应保持两页反馈的 ID 集合').toEqual(submissionIds.slice().sort())
    expect(after.every(record => record.is_read === true), '批量标读应覆盖第二页和来源筛选外的反馈').toBe(true)
    expect(after.find(record => String(record.id) === oldestId)?.is_read, '最早生成的反馈应标为已读').toBe(true)
    expect(after.find(record => String(record.id) === newestId)?.is_read, '最新生成的反馈应标为已读').toBe(true)
    const editedAt = new Map(originalRows.map(record => [String(record.id), record.updated_at]))
    expect(after.map(record => [record.id, record.updated_at]), '批量标读应保留每份反馈的最后编辑时间')
      .toEqual(after.map(record => [record.id, editedAt.get(String(record.id))]))
    const finalUnread = await readList(context.request, endpoint, 1, true, headers)
    expect(finalUnread.list, '独立未读查询应为空').toEqual([])
    expect(finalUnread.unread_count, '独立未读查询应返回零未读').toBe(0)
    const controlAfter = await readList(context.request, controlEndpoint, 1, false, headers)
    expect(controlAfter.unread_count, '对照表单应维持一条未读').toBe(1)
    expect(controlAfter.list, '对照表单的反馈内容及已读状态应保持').toEqual(controlBefore.list)
    expect(markRequests, '一次确认应只发送一条目标表单的批量标读请求').toHaveLength(1)
    expect(unexpectedWrites, '界面写请求应只包含目标表单的批量标读').toEqual([])
    await observer.stop({ signal })

    const evidence = { formId, controlFormId: controlFixture.formId, controlUnreadCount: controlAfter.unread_count,
      initialUnreadCount: SAMPLE_COUNT, unreadBeforeMarkAll: SAMPLE_COUNT - 1,
      unreadAfterMarkAll: marked.unread_count, verifiedFeedbackCount: after.length, verifiedPages: 2,
      markAllRequestCount: markRequests.length }
    logger('success', '已验证未读筛选、取消与确认、跨页标读和编辑时间保留', evidence)
    return evidence
  } catch (error) {
    failed = true
    if (!signal?.aborted && page && captureFailureScreenshot && artifactWriter) {
      try {
        await artifactWriter.captureScreenshot(page, 'screenshots/feedback-read-state-failure.png', {
          fullPage: true,
          mask: [page.locator('.navbar-wrap'), page.locator('input[type="password"]')],
        })
      } catch {
        logger('warning', '反馈未读专项失败截图未保存')
      }
    }
    throw error
  } finally {
    try {
      await observer?.stop({ signal })
      const fixtures = [fixture, controlFixture].filter(Boolean)
      const results = await Promise.allSettled(fixtures.map(async sample => {
        await sample.dispose()
        logger('info', '反馈未读专项表单已归档', { formId: sample.formId })
      }))
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          logger('error', '反馈未读专项表单清理失败', { formId: fixtures[index].formId, error: result.reason.message })
        }
      })
      const cleanupFailure = results.find(result => result.status === 'rejected')
      if (!failed && cleanupFailure) throw cleanupFailure.reason
    } finally {
      try {
        await fixtureRequest?.dispose()
      } finally {
        if (!await stopAbortClose()) await closePlaywrightHandles({ context, browser }, { logger })
      }
    }
  }
}
