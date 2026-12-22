import { launchGoogleChrome } from './support/google-chrome.mjs'
import { closePlaywrightHandles, closePlaywrightOnAbort, throwIfRunAborted } from './playwright-run-control.mjs'
import { expect } from './support/recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './support/environment-timeouts.mjs'
import { attachNetworkObserver } from './support/api-response-recorder.mjs'
import { waitForPageResponsesBeforeNavigation } from './support/page-response-completion.mjs'
import { observeUiReadiness } from './support/ui-readiness.mjs'
import { parseFormLinkContract } from './support/form-link-contract.mjs'
import { assertSubmissionScore } from './support/form-scoring.mjs'
import { verifyOnsitePayment } from './support/activity-onsite-confirm.mjs'
import { inspectActivityLists } from './support/activity-enrollment-lists.mjs'
import { manageActivitySubmissions } from './support/activity-submission-management.mjs'
import { verifyCancellation } from './support/activity-cancellations.mjs'

function check(actual, expected, label) {
  expect(actual, label).toEqual(expected)
  flowExpect(actual, label).toEqual(expected)
}

function parameter(variables, key) {
  const raw = variables[key]
  if (!raw) throw new Error(`缺少 ${key}，请传入活动创建及公开报名结果`)
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

export function resolveManagement({ variables = {}, environmentCode, siteBaseUrl, apiBaseUrl, extraHTTPHeaders }) {
  const site = new URL(siteBaseUrl)
  if (!['TEST', 'HK_PROD'].includes(environmentCode) || site.hostname.endsWith('.lingxi360.com')
    || new URL(apiBaseUrl).origin !== site.origin || !extraHTTPHeaders?.Authorization) {
    throw new Error('活动报名管理需要香港版同源后台及登录凭据')
  }
  const form = parseFormLinkContract(variables.FORM_CONTRACT)
  const activity = parameter(variables, 'ACTIVITY_CONTRACT')
  const enrollment = parameter(variables, 'ACTIVITY_ENROLLMENT_CONTRACT')
  const assertions = parameter(variables, 'SUBMISSION_ASSERTIONS')
  const blocked = enrollment?.status === 'quota_blocked'
  if (!form?.items?.length || !activity?.slots?.length || (!blocked && !enrollment?.submissionId)) {
    throw new Error('活动报名管理需要已发布的活动和成功提交的答卷')
  }
  for (const id of [activity.formId, activity.activityId]) {
    flowExpect(id, '表单、活动和答卷 ID 必须有效').toMatch(/^[a-zA-Z0-9_-]+$/)
  }
  for (const key of ['formId', 'title', 'revisionNo']) check(form[key], activity[key], `创建步骤 ${key}`)
  for (const key of ['formId', 'activityId', 'activityCode', 'quota']) check(enrollment[key], activity[key], `公开报名步骤 ${key}`)
  const ids = {
    FORM_ID: activity.formId,
    ACTIVITY_ID: activity.activityId,
    SUBMISSION_ID: enrollment.submissionId,
    ACTIVITY_SLOT_ID: activity.slots[0].slotId,
    ACTIVITY_SESSION_ID: activity.slots[0].sessions?.[0]?.sessionId,
  }
  for (const [key, id] of Object.entries(ids)) {
    if (variables[key]) check(variables[key], id, `管理步骤 ${key}`)
  }
  const sessionIds = activity.slots.flatMap(slot => {
    if (!Array.isArray(slot.sessions) || !slot.sessions.length) throw new Error('请传入创建步骤原始场次数据，历史记录中的脱敏值无法用于管理')
    return slot.sessions.map(session => session.sessionId)
  })
  flowExpect(sessionIds.length, '必须有已发布的活动场次').toBeGreaterThan(0)
  for (const id of sessionIds) flowExpect(id, '有效的场次 ID').toMatch(/^[a-zA-Z0-9_-]+$/)
  check(enrollment.sessionIds, sessionIds, '报名与创建场次一致')
  check(new Set(sessionIds).size, sessionIds.length, '每个场次只出现一次')
  // 成功报名后第二次被拦截也会有 rejection。只有整份首次报名未成功时才跳过。
  if (blocked) {
    check(enrollment.enrollmentType, activity.enrollmentType, '整份拦截的报名方式')
    check(enrollment.submissionId, null, '名额不足未创建答卷')
    check(Boolean(enrollment.orderNo), false, '名额不足未创建订单')
    check(enrollment.enrollmentIds, [], '名额不足未创建报名记录')
    check(enrollment.participantCount, 0, '名额不足未新增参与者')
    check(assertions, {}, '名额不足不应携带其他答卷断言')
    check(enrollment.rejection?.reason, 'quota', '仅允许已验证的名额拦截跳过管理')
    check([40004, 800003].includes(enrollment.rejection.code), true, '名额拦截业务码')
    const remaining = enrollment.remainingBefore
    check(Number.isSafeInteger(remaining) && remaining >= 0 && remaining <= activity.quota
      && remaining < (activity.enrollmentType === 'multiple' ? 2 : 1), true, '剩余名额确实不足以整份报名')
    check(enrollment.remainingAfter, remaining, '拦截后剩余名额不变')
    const { formId, activityId, activityCode } = activity
    const managementContract = { formId, activityId, activityCode, submissionId: null, enrollmentIds: [],
      remaining, skipped: true, reason: 'quota_blocked' }
    return { activity, blockedResult: { ...managementContract, managementContract } }
  }
  flowExpect(enrollment.submissionId, '答卷 ID 必须有效').toMatch(/^[a-zA-Z0-9_-]+$/)
  check(assertions.title, activity.title, '答卷断言对应本次活动')
  for (const key of ['username', 'mobile', 'email', 'input']) {
    flowExpect(form.items.some(item => item.item_key === form.fieldKeys?.[key]), `表单必须含有效的 ${key} 题目标识`).toBe(true)
  }
  const names = [assertions.primaryContactName, assertions.groupContactName].filter(Boolean)
  check(names.length, activity.enrollmentType === 'self' ? 1 : 2, '报名方式与答卷联系人数量一致')
  if (enrollment.enrollmentType) check(enrollment.enrollmentType, activity.enrollmentType, '前序报名方式一致')
  if (enrollment.participantCount != null) check(enrollment.participantCount, names.length, '前序参与人数一致')
  check(names.length, enrollment.remainingBefore - enrollment.remainingAfter, '报名人数与前序名额变化一致')
  check(enrollment.enrollmentIds.length, activity.payment ? 0 : names.length, '前序正式报名记录数')
  check(Boolean(enrollment.orderNo), Boolean(activity.payment), '订单应对应本次现场付款活动')
  if (activity.payment) flowExpect(enrollment.orderNo).toMatch(/^[a-zA-Z0-9_-]+$/)
  return { activity, form, enrollment, assertions, names }
}

function adminRequests(context, options, formId) {
  const base = `${options.apiBaseUrl.replace(/\/$/, '')}/be`
  const request = async (path, data, expectedCode = 0) => {
    throwIfRunAborted(options.signal)
    const response = await context.request.fetch(`${base}${path}`, {
      method: data ? 'POST' : 'GET', headers: { Authorization: options.extraHTTPHeaders.Authorization },
      data, maxRedirects: 0, maxRetries: data ? 0 : 1, timeout: scaleTimeout(30000),
    })
    check(response.ok(), true, `管理端 ${path} HTTP 成功`)
    const body = await response.json()
    check(Number(body.code), expectedCode, `管理端 ${path} 业务码`)
    return body.data
  }
  const read = (path = '') => request(`/form/${formId}${path}`)
  return { request, read }
}

async function readRows({ read, enrollment }) {
  const { list, meta } = await read('/activity/enrollment?per_page=100')
  check(list.length, meta.total, '完整取得本次活动报名记录')
  return list.filter(row => row.form_submission_id === enrollment.submissionId)
}

async function inspectSource(context) {
  const { read, activity, form, enrollment, assertions } = context
  const [detail, meta, answer, rows] = await Promise.all([
    read('/activity'), read(), read(`/submission/${enrollment.submissionId}`), readRows(context),
  ])
  check(detail.activity.id, activity.activityId, '正式活动 ID')
  check(detail.activity.form_id, form.formId, '正式活动表单')
  check(detail.activity.status, 'published', '正式活动已发布')
  check(detail.activity.activity_code, enrollment.activityCode, '活动编号')
  check(detail.activity.activity_type, activity.activityType, '活动类型')
  check(detail.activity.enrollment_type, activity.enrollmentType, '正式活动报名方式')
  check(detail.activity.title, activity.title, '管理操作前验证活动标题')
  check(Number(meta.form.current_revision_no), form.revisionNo, '操作前核对发布版本')
  check(Number(meta.form.submission_quota), activity.quota, '后台名额上限')
  check(answer.submission.id, enrollment.submissionId, '答卷详情 ID')
  check(answer.submission.form_id, activity.formId, '答卷所属报名表')
  check(Number(answer.submission.revision_no), activity.revisionNo, '答卷所属发布版本')
  check(answer.submission.source, 'client', '本次答卷来自公开报名')
  assertSubmissionScore(answer.submission, assertions.totalScore, '后台管理答卷')
  const items = new Map(answer.items.map(item => [item.item_key, item]))
  for (const field of form.items) {
    if (['page', 'description', 'divider', 'field_group'].includes(field.type_code) || field.item_kind === 'system') continue
    const item = items.get(field.item_key)
    expect(item?.type_code, `${field.label} 作答题型对应发布版本`).toBe(field.type_code)
    expect(item?.value?.[0]?.answer, `${field.label} 后台保留实际答案`).toBeDefined()
  }
  for (const [index, name] of context.names.entries()) {
    const field = index === 0 ? form.fieldKeys.username : form.fieldKeys.groupUsername
    check(items.get(field)?.value?.[0]?.answer?.name_zh, name, `操作前核对参与者 ${index + 1} 姓名`)
  }
  const audit = meta.form.abilities?.find(item => item.code === 'audit')
  check([1, 2].includes(Number(audit?.enabled)), true, '报名管理应取得反馈核准能力开关')
  return { answer, rows, used: Number(meta.form.submission_count), auditEnabled: Number(audit.enabled) === 1 }
}

async function manage(context) {
  const { activity, enrollment, read, names, logger, observer } = context
  Object.assign(context, await inspectSource(context))
  let payment
  if (activity.payment) {
    observer.setPhase('现场订单与确认收款')
    payment = await verifyOnsitePayment(context)
    await flowExpect.poll(async () => (await readRows(context)).length, {
      message: '确认收款后应为每人生成一条报名记录', timeout: scaleTimeout(45000),
    }).toBe(names.length)
    context.rows = await readRows(context)
    check(Number((await read()).form.submission_count), context.used, '确认收款不得重复占用名额')
    logger('success', '现场现金收款及重复收款拦截已核对')
  } else {
    check(context.rows.map(row => row.id).sort(), [...enrollment.enrollmentIds].sort(), '管理的报名记录必须来自第二步')
  }
  check(context.rows.map(row => row.name).sort(), [...names].sort(), '报名者名单与本次答卷一致')
  check(new Set(context.rows.map(row => row.submission_participant_id)).size, names.length, '每名报名者独立关联一位参与者')
  observer.setPhase('报名记录与答卷管理')
  await inspectActivityLists(context)
  const submissions = await manageActivitySubmissions(context)
  let cancellation
  if (!activity.payment) {
    observer.setPhase('取消报名与重新报名')
    cancellation = await verifyCancellation(context)
  }
  return managementResult(context, { payment, submissions, cancellation })
}

async function managementResult(context, { payment, submissions, cancellation }) {
  const { read, activity, enrollment } = context
  const [people, schedule] = await Promise.all([read('/activity/enrollment?per_page=100'), read('/activity/session')])
  check(people.list.length, people.meta.total, '管理后报名记录完整回读')
  const managedIds = new Set([enrollment.submissionId, submissions.submissionId, cancellation?.repeated.submissionId].filter(Boolean))
  const active = people.list.filter(row => row.status === 'success')
  const enrollmentIds = active.filter(row => managedIds.has(row.form_submission_id)).map(row => row.id)
  const expectedIds = new Set([
    ...context.rows.map(row => row.id),
    ...submissions.enrollmentIds,
    ...(cancellation?.repeated.enrollmentIds ?? []),
  ])
  for (const id of cancellation?.cancelledIds ?? []) expectedIds.delete(id)
  check([...enrollmentIds].sort(), [...expectedIds].sort(), '有效报名包含本轮代填与重报并剔除已取消者')
  check(new Set(enrollmentIds).size, enrollmentIds.length, '后续场次管理只传递唯一有效报名 ID')
  const sessions = schedule.slots.flatMap(slot => slot.sessions)
  check(sessions.map(row => row.id).sort(), [...enrollment.sessionIds].sort(), '管理结束时场次与发布结果一致')
  check(schedule.summary.participant_times, sessions.length * active.length, '管理后总参与人次对应全部有效报名')
  for (const session of sessions) {
    expect(session.expected_count, `场次 ${session.id} 最终应到人数`).toBe(active.length)
    expect(session.attended_count, `场次 ${session.id} 尚未签到`).toBe(0)
  }
  const remaining = cancellation?.repeated.remainingAfter ?? enrollment.remainingAfter
  const managementContract = { formId: activity.formId, activityId: activity.activityId, activityCode: activity.activityCode,
    submissionId: enrollment.submissionId, enrollmentIds, remaining, payment, submissions, cancellation }
  return { ...managementContract, managementContract }
}

export async function run(options) {
  const input = resolveManagement(options)
  const { siteBaseUrl, apiBaseUrl, signal, artifactWriter, logger, ignoreHTTPSErrors, extraHTTPHeaders } = options
  const locale = input.activity.adminLocale
  throwIfRunAborted(signal)
  if (input.blockedResult) {
    logger?.('info', '公开报名已验证整份名额拦截，无答卷，跳过报名管理操作')
    return input.blockedResult
  }
  const browser = await launchGoogleChrome()
  const stop = closePlaywrightOnAbort(signal, () => ({ browser }), { logger })
  let observer
  let page
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors, locale, timezoneId: 'Asia/Hong_Kong', viewport: { width: 1680, height: 1050 } })
    observer = attachNetworkObserver(context, { initialPhase: '校验活动与报名来源',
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
    const output = await manage({ ...input, ...adminRequests(context, options, input.activity.formId), browser, options, observer,
      page, siteBaseUrl, apiBaseUrl, signal, artifactWriter, logger, check })
    await waitForPageResponsesBeforeNavigation(page, observer, { origins: [new URL(siteBaseUrl).origin], signal, logger })
    logger('success', '已核对活动提报、报名记录及管理操作', { activityCode: output.activityCode, activeCount: output.enrollmentIds.length })
    return output
  } catch (error) {
    if (page && !signal?.aborted) {
      const artifact = await artifactWriter.captureScreenshot(page, `screenshots/活动报名管理-${Date.now()}.png`,
        { fullPage: true, animations: 'disabled' }).catch(() => undefined)
      logger('error', '活动报名管理校验失败', { artifact })
    }
    throw error
  } finally {
    try { await observer?.stop({ signal }) } finally {
      if (!await stop()) await closePlaywrightHandles({ browser }, { logger })
    }
  }
}
