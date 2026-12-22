import { launchGoogleChrome } from './support/google-chrome.mjs'
import { closePlaywrightHandles, closePlaywrightOnAbort, throwIfRunAborted } from './playwright-run-control.mjs'
import { expect } from './support/recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './support/environment-timeouts.mjs'
import { attachNetworkObserver } from './support/api-response-recorder.mjs'
import { clickWhenReady, observeUiReadiness } from './support/ui-readiness.mjs'
import { preserveMutationResponseBeforeNavigation } from './support/navigation-response-body.mjs'
import { waitForPageResponsesBeforeNavigation } from './support/page-response-completion.mjs'
import { parseFormLinkContract } from './support/form-link-contract.mjs'
import { assertPublicDesignerContent } from './support/form-designer-rich-content.mjs'
import { createChoiceEnhancementContract } from './support/form-enhanced-settings.mjs'
import { assertStoredSettings } from './support/form-post-collection-settings.mjs'
import { assertStockChange, assertSupplementPayload, choiceStock, inspectPublicEnhancements } from './support/form-public-enhancements.mjs'
import { resolveChannelFormUrl, assertSubmittedChannel } from './support/submission-search-samples.mjs'
import { expectedSubmissionScore, assertSubmissionScore } from './support/form-scoring.mjs'
import { checkPaymentMethod, checkTiers } from './support/activity-payment.mjs'
import { activitySample, checkPublicSummary } from './activity-single-publish.ui.spec.mjs'
import { waitForSignupStart } from './support/activity-schedule.mjs'
import {
  buildFormUrl, createTestData, createUploadFixtures, assertPublishedFormContract, fillPublishedPages,
  assertSubmissionQuotaRejection, assertSubmissionPayload, createSubmissionAssertions, parseSubmissionRequestPayload, waitForPublicMutation,
  waitForSubmissionResultRead, assertSubmissionResultRead, assertVisibleSubmissionResult,
} from './form-lpxavn-submit.ui.spec.mjs'

function requireValue(actual, expected, label) {
  expect(actual, label).toEqual(expected)
  flowExpect(actual, label).toEqual(expected)
}

export function resolveRegistration({ variables = {}, siteBaseUrl, apiBaseUrl, environmentCode, extraHTTPHeaders }) {
  const site = new URL(siteBaseUrl)
  if (!['TEST', 'HK_PROD'].includes(environmentCode) || site.hostname.endsWith('.lingxi360.com')) {
    throw new Error('活动报名仅适用于香港版 TEST 或 HK_PROD')
  }
  if (new URL(apiBaseUrl).origin !== site.origin || !extraHTTPHeaders?.Authorization) {
    throw new Error('活动回读需要同源后台 API 和环境登录凭据')
  }
  const form = parseFormLinkContract(variables.FORM_CONTRACT)
  let activity = variables.ACTIVITY_CONTRACT
  if (typeof activity === 'string' && activity.trim()) {
    try { activity = JSON.parse(activity) } catch { throw new Error('ACTIVITY_CONTRACT 必须是活动发布脚本输出的 JSON 对象') }
  }
  if (!form?.items?.length || !form.settings?.channel || !activity?.slots?.length || !activity.activityId) {
    throw new Error('请先运行活动创建与发布脚本，传入 ACTIVITY_CONTRACT 和 FORM_CONTRACT')
  }
  const { formId, quota, scenario, adminLocale, enrollmentType } = activity
  flowExpect(formId, '活动表单 ID 必须有效').toMatch(/^[A-Za-z0-9_-]+$/)
  for (const key of ['formId', 'title', 'revisionNo']) requireValue(form[key], activity[key], `活动及表单联动参数 ${key}`)
  const publishedIds = {
    FORM_ID: formId,
    ACTIVITY_ID: activity.activityId,
    ACTIVITY_SLOT_ID: activity.slots[0].slotId,
    ACTIVITY_SESSION_ID: activity.slots[0].sessions?.[0]?.sessionId,
  }
  for (const [name, value] of Object.entries(publishedIds)) {
    if (variables[name]) requireValue(String(variables[name]), value, `${name} 应匹配发布结果`)
  }
  flowExpect(activity.date, '发布结果必须保留活动开始日期').toMatch(/^\d{4}-\d{2}-\d{2}$/)
  const sample = activitySample({ ACTIVITY_SCENARIO: scenario, ACTIVITY_QUOTA: quota, ACTIVITY_ENROLLMENT_TYPE: enrollmentType }, adminLocale, activity.date)
  requireValue(activity.endDate, sample.endDate, '活动结束日期须与发布时排期一致')
  requireValue(activity.slots.map(slot => Array.isArray(slot.sessions) ? slot.sessions.map(session => session.date).sort() : null),
    sample.slots.map(slot => slot.dates), '每个时段的场次日期应按发布时的开始日期计算')
  requireValue(Boolean(activity.payment), sample.onsite, '活动现场付款场景与票档配置')
  requireValue(activity.enrollmentType, sample.enrollmentType, '报名方式应与发布配置相符')
  if (variables.ACTIVITY_ENROLLMENT_TYPE) {
    requireValue(activity.enrollmentType, variables.ACTIVITY_ENROLLMENT_TYPE, '流水线报名方式应与发布活动一致')
  }
  requireValue(activity.duplicateCheckRules, ['mobile'], '按手机号判重')
  const url = resolveChannelFormUrl(buildFormUrl(siteBaseUrl, `/form/?id=${formId}`), form.settings.channel)
  requireValue(url, activity.link, '公开报名页渠道链接必须与本次活动一致')
  const sessions = activity.slots.flatMap(slot => slot.sessions)
  requireValue(sessions.length, sample.sessionCount, '联动参数必须覆盖全部场次')
  const sessionIds = sessions.map(session => session.sessionId)
  requireValue(new Set(sessionIds).size, sessions.length, '联动参数不得重复引用同一场次')
  const participantCount = enrollmentType === 'self' ? 1 : 2
  return { activity, form, sample, url, sessions, participantCount, publicOrigin: new URL(url).origin }
}

async function readData(response, label) {
  const body = await response.json()
  requireValue(response.ok(), true, `${label} HTTP 应成功`)
  requireValue(String(body?.code), '0', `${label}业务码应成功`)
  flowExpect(body.data, `${label}必须含有业务数据`).toBeTruthy()
  return body.data
}

async function snapshot(read, registration, stage) {
  const { activity, sessions } = registration
  const [detail, list, schedule, submissions] = await Promise.all([
    read(''), read('/activity/enrollment?per_page=100'), read('/activity/session'), read('/submission?per_page=100'),
  ])
  requireValue(String(detail.form.id), activity.formId, `${stage}后台报名表 ID`)
  requireValue(Number(detail.form.current_revision_no), activity.revisionNo, `${stage}活动发布版本`)
  requireValue(Number(detail.form.submission_quota), activity.quota, `${stage}后台总名额`)
  if (stage === '报名前' && registration.form.settings.agreement) {
    const published = registration.form.settings
    assertStoredSettings(detail.form, published, { published: true, notificationTemplates: await read('/notification/template') })
    const preview = published.preview
    expect(preview?.loaded && preview.closed, '发布步骤应已完成后台预览并关闭').toBe(true)
    expect(preview?.failedApiCount, '发布预览接口错误数').toBe(0)
    expect(preview?.failedResourceCount, '发布预览资源错误数').toBe(0)
  }
  const settings = detail.form.submit_config
  requireValue(settings.frequency.not_allow_multiple_submissions.condition, ['mobile'], '手机号判重条件')
  requireValue(Number(settings.frequency.not_allow_multiple_submissions.enabled), 1, '禁止重复报名')
  expect(settings.time_range_close_rule.start_time, '报名时间起点').toBe(activity.signupStart)
  expect(settings.time_range_close_rule.end_time, '报名时间终点').toBe(activity.signupEnd)
  if (activity.payment) checkPaymentMethod(detail.form, activity.payment.mode, requireValue)
  const rows = list.list
  requireValue(rows.length, list.meta.total, `${stage}报名记录应完整回读`)
  requireValue(submissions.list.length, submissions.meta.total, `${stage}答卷列表应完整回读`)
  const active = rows.filter(row => row.status === 'success')
  const used = Number(detail.form.submission_count)
  // 取消报名仅解除场次关联。管理员代填计入表单总人数，但不占公开配额。
  const adminIds = new Set(submissions.list.filter(answer => answer.source === 'admin').map(answer => String(answer.id)))
  const adminCount = rows.filter(row => adminIds.has(String(row.form_submission_id))).length
  if (!activity.payment) expect(used, `${stage}累计名额应包含已取消的报名者`).toBe(rows.length)
  const publicCount = used - adminCount
  flowExpect(publicCount, `${stage}公开名额占用不得超过上限`).toBeLessThanOrEqual(activity.quota)
  expect(schedule.summary.participant_times, `${stage}总报名人次应按参与者乘场次数计算`).toBe(active.length * sessions.length)
  expect(schedule.summary.attended_times, `${stage}报名不能产生签到人次`).toBe(0)
  requireValue(schedule.summary.session_count, sessions.length, `${stage}全部时段场次总数`)
  for (const slot of activity.slots) {
    const group = schedule.slots.find(row => String(row.slot_id) === slot.slotId)
    requireValue(group?.sessions?.length, slot.sessions.length, `${stage}时段 ${slot.slotId} 场次数`)
    for (const session of slot.sessions) {
      const row = group.sessions.find(current => String(current.id) === session.sessionId)
      const label = `${stage}场次 ${session.sessionId}`
      requireValue(row?.session_date, session.date, `${label} 日期`)
      expect(row.expected_count, `${label} 应到人数`).toBe(active.length)
      expect(row.attended_count, `${label} 签到人数`).toBe(0)
      expect(row.status, `${label} 状态`).toBe(session.status)
      expect(row.location?.address, `${label} 活动地点`).toBe(session.location.address)
    }
  }
  return { answers: submissions.list, used, remaining: activity.quota - publicCount, rows, ids: rows.map(row => String(row.id)).sort(),
    submissions: submissions.list.map(row => String(row.id)).sort() }
}

export async function checkStoredSubmission(read, registration, submissionId, data, score, assertions, tier, orderNo) {
  const { form, activity, participantCount } = registration
  const path = `/submission/${encodeURIComponent(submissionId)}`
  const { submission, items } = await read(path)
  requireValue(String(submission.id), submissionId, '后台详情应返回本次答卷')
  requireValue(String(submission.form_id), activity.formId, '后台答卷应绑定本次报名表')
  requireValue(Number(submission.revision_no), activity.revisionNo, '后台答卷应绑定本次发布版本')
  assertSubmissionScore(submission, score, '活动报名后台详情')
  expect(submission.channel?.code, '报名详情渠道编码').toBe(form.settings.channel.code)
  expect(submission.channel?.title, '报名详情渠道名称').toBe(form.settings.channel.title)
  const answers = new Map(items.map(item => [item.item_key, item.value?.[0]?.answer]))
  expect(answers.get('channel'), '报名原始渠道答案应保留编码').toBe(form.settings.channel.code)
  for (const key of ['username', 'groupUsername'].slice(0, participantCount)) {
    expect(answers.get(form.fieldKeys[key])?.name_zh, `后台报名答卷 ${key} 姓名`).toBe(data[key])
  }
  if (participantCount === 1) expect(answers.get(form.fieldKeys.groupInput), '本人报名题组文本答案').toBe(data.groupInput)
  expect(answers.get(form.fieldKeys.gender)?.value, '后台报名答卷应保存性别答案').toEqual(['female'])
  for (const [key, supplements] of Object.entries(assertions.choiceSupplements ?? {})) {
    expect(answers.get(key)?.supplements, `后台报名答卷 ${key} 选项补充文字`).toEqual(supplements)
  }
  if (!activity.payment) return
  const tickets = answers.get(activity.payment.itemKey)
  expect(tickets, '后台报名答卷应记录实际购买的票档、单价和数量').toMatchObject([
    { value: tier.value, price: tier.price, quantity: participantCount, currency: 'HKD' },
  ])
  const payment = await read(`${path}/payment-detail`)
  requireValue(payment.source.form_id, activity.formId, '后台付款详情应关联本次报名表')
  requireValue(payment.source.activity_id, activity.activityId, '后台付款详情应关联本次活动')
  requireValue(payment.order.order_no, orderNo, '后台订单号应与公开现场付款订单一致')
  requireValue(payment.order.order_status, 'pending', '后台现场付款订单应待确认')
  expect(payment.items, '后台订单应仅包含本次购买的票档和实际数量').toMatchObject([{ label: tier.label, quantity: participantCount }])
  expect(payment.amount_summary.currency, '后台订单币种').toBe('HKD')
  const amount = String(payment.amount_summary.actual_amount).replace(/^HK\$\s*/, '').replaceAll(',', '')
  expect(Number(amount), '后台订单实付金额应与公开查单一致').toBe(tier.price * participantCount)
}

async function checkParticipants(read, registration, before, after, submissionId, data, score) {
  const { participantCount } = registration
  const added = after.rows.filter(row => !before.ids.includes(String(row.id)))
  requireValue(after.submissions, [...before.submissions, submissionId].sort(), '后台应仅新增本次报名答卷')
  const answer = after.answers.find(row => String(row.id) === submissionId)
  expect(answer?.source, '后台答卷应来自公开页').toBe('client')
  if (score !== undefined) expect(Number(answer?.total_score), '后台报名答卷得分').toBe(Number(score))
  expect(answer?.channel?.code, '后台答卷分享渠道').toBe(registration.form.settings.channel.code)
  expect(answer?.channel?.title, '后台答卷分享渠道名称').toBe(registration.form.settings.channel.title)
  expect(Number(answer?.revision_no), '后台答卷版本').toBe(registration.activity.revisionNo)
  requireValue(after.used, before.used + participantCount, '一份答卷应按本次实际人数占用名额')
  if (registration.activity.payment) {
    requireValue(after.ids, before.ids, '现场付款待确认，应预占名额并等待确认后生成正式报名记录')
    return []
  }
  requireValue(added.length, participantCount, '报名记录应与本次报名人数相符')
  const names = [data.username, data.groupUsername].slice(0, participantCount)
  const ids = names.map(name => {
    const row = added.find(item => item.name === name)
    requireValue(Boolean(row), true, `报名者 ${name} 应出现在报名列表`)
    requireValue(String(row.form_submission_id), submissionId, `报名者 ${name} 应归属本次答卷`)
    expect(row.status, `报名者 ${name} 报名成功`).toBe('success')
    expect(row.signin_count, `报名者 ${name} 签到次数`).toBe(0)
    expect(row.cancelled_at, `报名者 ${name} 取消时间`).toBeFalsy()
    return String(row.id)
  })
  requireValue(new Set(ids).size, participantCount, '报名者的报名 ID 应唯一')
  expect(new Set(added.map(row => row.submission_participant_id)).size, '参与者 ID 应唯一').toBe(participantCount)
  for (const { sessionId } of registration.sessions) {
    const { participants } = await read(`/activity/session/${encodeURIComponent(sessionId)}`)
    for (const [index, id] of ids.entries()) {
      const matches = participants.filter(row => String(row.activity_enrollment_id) === id)
      expect(matches, `场次 ${sessionId} 必须仅关联报名者 ${id} 一次`).toHaveLength(1)
      expect(matches[0]?.attendance_status, `场次 ${sessionId} 报名者 ${id} 待签到`).toBe('to_signin')
      expect(matches[0]?.participant_status, `场次 ${sessionId} 报名者 ${id} 正常参与`).toBe('normal')
      expect(matches[0]?.name, `场次 ${sessionId} 报名者 ${id} 姓名`).toBe(names[index])
    }
  }
  return ids
}

async function loadPage(page, registration, options, before) {
  const { activity, form, url, sample, publicOrigin, sessions } = registration
  const { formId, sourceLanguage } = activity
  const wait = path => page.waitForResponse(response => {
    const target = new URL(response.url())
    return target.origin === publicOrigin && target.pathname.endsWith(path) && response.request().method() === 'GET'
  })
  const [config, summary] = await Promise.all([
    wait(`/f/form/${formId}`), wait(`/f/activity/${formId}/summary`), page.goto(url, { waitUntil: 'domcontentloaded' }),
  ])
  const detail = await readData(config, '公开报名页配置')
  const publicForm = detail.form
  requireValue(Number(publicForm.is_activity), 1, '公开报名页应为活动')
  requireValue(String(publicForm.form_id ?? publicForm.id), formId, '公开活动必须关联本次表单')
  requireValue(Number(detail.revision_no), activity.revisionNo, '公开报名页版本')
  requireValue(publicForm.status, 'published', '公开活动已发布')
  requireValue(publicForm.title, activity.title, '公开活动标题')
  expect(publicForm.subtitle, '公开报名页说明').toBe(sample.subtitle)
  expect(publicForm.source_language, '公开报名页原文语言').toBe(sourceLanguage)
  expect(publicForm.resolved_language, '公开报名页默认语言').toBe(sourceLanguage)
  const portal = publicForm.share_config?.portal_publish
  requireValue(Number(portal?.enabled) === 1 && Number(portal.participation?.login_required) === 1, false,
    '此活动要求登录，请使用允许访客报名的活动发布结果')
  const settings = publicForm.submit_config
  requireValue(Number(settings.submission_quota.enabled), 1, '报名名额限制开启')
  requireValue(Number(settings.submission_quota.quota), activity.quota, '公开报名名额与发布配置一致')
  await checkPublicSummary(page, summary, activity, { ...sample, ...activity, sessionCount: sessions.length,
    slots: activity.slots.map(slot => ({ start: slot.startTime, end: slot.endTime })) })
  await expect(page.locator('.fb-runtime-form-title:visible').first(), '公开报名页应显示活动标题').toHaveText(activity.title)
  await expect(page.locator('.fb-runtime-form-subtitle:visible').first(), '公开报名页活动说明').toHaveText(sample.subtitle)
  await assertPublicDesignerContent(page, form.richContent)
  const { agreement, promotion, enhancements } = form.settings
  if (agreement) {
    const policy = publicForm.common_config?.[agreement.configKey]
    expect(policy?.enabled, '公开活动应启用用户协议').toBe(1)
    expect(policy?.name, '协议名称应与创建时一致').toBe(agreement.name)
    expect(policy?.content, '公开用户协议正文').toBe(agreement.body)
    expect(policy?.confirm_required, '协议阅读要求').toBe(agreement.savedParameters.confirm_required)
  }
  if (promotion) {
    expect(publicForm.notification_config?.promotion_link, '公开推广链接、按钮及跳转方式').toEqual(promotion.savedParameters)
  }
  if (enhancements?.resultDisplay?.timings.includes('before')) {
    expect(publicForm.ext_config?.result_display, '公开页结果展示设置应与发布时一致').toEqual(enhancements.resultDisplay)
    const card = page.locator('[data-public-result-card]')
    // 已有成功答卷但日报尚未生成时，填写页暂时没有统计快照。结果页另行核对实时计票。
    if (before.answers.length && detail.result_display === null) {
      await expect(card, '统计暂不可用时应隐藏卡片，避免展示错误的零票统计').toHaveCount(0)
    } else {
      await expect(card, '报名前应显示自动统计').toBeVisible()
      requireValue(detail.result_display?.questions.map(item => item.item_key).sort(),
        enhancements.choices.map(choice => choice.itemKey).sort(), '报名前参与统计的选择题范围')
    }
  }
  const body = { code: 0, data: detail }
  const contract = assertPublishedFormContract(body, formId, form, { environmentCode: options.environmentCode, activity })
  requireValue(contract.pageFieldKeys, form.pageFieldKeys, '公开报名页三页全部题目标识应匹配')
  const input = detail.items.find(item => item.item_key === contract.fieldKeys.input)
  expect(input.label, '报名页单行文本业务标题').toBe(sample.inputTitle)
  const gender = detail.items.find(item => item.item_key === contract.fieldKeys.gender)
  expect(gender.option.choices.map(option => option.value), '性别选项').toEqual(['male', 'female', 'secret'])
  if (activity.payment) {
    const { mode, tiers, itemKey } = activity.payment
    flowExpect(['cash', 'onsite'], '仅允许现场付款').toContain(mode)
    checkPaymentMethod(publicForm, 'onsite', requireValue)
    checkTiers(detail.items.find(item => item.item_key === itemKey), tiers, requireValue)
  }
  return { body, contract, stock: choiceStock(body) }
}

async function checkAgreement(page, settings) {
  if (!settings.agreement) return
  const link = page.getByRole('button', { name: settings.agreement.name })
  await flowExpect(link, '最后一页应显示本次活动用户协议').toBeVisible()
  await clickWhenReady(link)
  const dialog = page.locator('[role="dialog"][aria-labelledby="privacy-agreement-title"]')
  await expect(dialog.locator('header h2'), '协议弹窗标题').toHaveText(settings.agreement.name)
  await expect(dialog.locator('.fb-richtext-view'), '协议弹窗应显示本次运行的正文').toContainText(settings.runMarker)
  await clickWhenReady(dialog.locator('header button'))
  await expect(dialog, '协议弹窗关闭后可继续报名').toBeHidden()
}

async function checkFeedback(page, settings, detail) {
  const screen = page.locator('[data-submit-success-screen]')
  if (settings.feedback?.enabled && !settings.feedback.skipped) {
    expect(detail.feedback_html, '结果接口应返回本次活动回馈').toContain(settings.runMarker)
    const copy = screen.locator('[data-submit-custom-copy]')
    await expect(copy, '自定义回馈应包含本次运行标识').toContainText(settings.runMarker)
    const content = await copy.evaluate((node, html) => {
      const saved = new DOMParser().parseFromString(html, 'text/html').body
      const describe = root => ({
        text: root.textContent.replace(/\s+/g, ''),
        links: [...root.querySelectorAll('a')].map(link => link.getAttribute('href')),
        images: [...root.querySelectorAll('img')].map(image => image.getAttribute('src')),
      })
      return { actual: describe(node), expected: describe(saved) }
    }, settings.feedback.body)
    expect(content.actual, '自定义回馈文字、链接和图片应匹配发布版本').toEqual(content.expected)
    for (const tag of ['h2', 'strong', 'em', 'u', 's', 'mark', 'ul > li', 'ol > li']) {
      await expect(copy.locator(tag).first(), `自定义回馈保留 ${tag} 格式`).toBeVisible()
    }
    await expect(copy.locator('img').first(), '回馈图片应成功加载').toHaveJSProperty('complete', true)
    expect(await copy.locator('img').first().evaluate(img => img.naturalWidth), '回馈图片应可解码').toBeGreaterThan(0)
  }
  if (settings.promotion?.enabled) {
    await expect(screen.locator('[data-submit-promotion-link-button]'), '结果页底部推广按钮文案')
      .toHaveText(settings.promotion.buttonText)
  }
}

async function selectTickets(page, payment, tier, participantCount) {
  const cards = page.locator('.fb-runtime-payment-tier-card')
  await flowExpect(cards, '现场付款应展示全部票档').toHaveCount(payment.tiers.length)
  for (const [index, tier] of payment.tiers.entries()) {
    await expect(cards.nth(index), `票档 ${index + 1} 名称`).toContainText(tier.label)
  }
  const card = cards.nth(payment.tiers.indexOf(tier))
  const control = card.locator('.fb-runtime-payment-tier-control')
  if (!await control.isChecked()) await clickWhenReady(control)
  await expect(control, '现场付款目标票档已选中').toBeChecked()
  const stepper = card.locator('.fb-runtime-payment-quantity-stepper')
  if (participantCount === 2 && await stepper.locator('input').inputValue() === '1') await clickWhenReady(stepper.locator('button').last())
  await flowExpect(stepper.locator('input'), '购票数量应等于本次报名人数').toHaveValue(String(participantCount))
  await clickWhenReady(page.locator('.fb-runtime-submit-button-wrap button.fb-runtime-submit-button'))
  const dialog = page.locator('[data-fb-payment-confirm-overlay]')
  await flowExpect(dialog, '报名应弹出现场付款确认框').toBeVisible()
  await expect(dialog, '现场付款票档').toContainText(tier.label)
  await expect(dialog, '现场付款总额').toContainText(String(tier.price * participantCount))
  const mode = dialog.getByRole('button', { name: /現場|现场|on[ -]?site|cash/i })
  await flowExpect(mode, '确认页应提供现场付款方式').toHaveCount(1)
  await clickWhenReady(mode)
  return dialog.locator('button').last()
}

function waitForResult(page, registration) {
  const { activity, publicOrigin } = registration
  const { formId } = activity
  const result = waitForSubmissionResultRead(page, publicOrigin, formId)
  if (!activity.payment) return Promise.all([result])
  const order = page.waitForResponse(response => {
    const target = new URL(response.url())
    return response.request().method() === 'GET' && target.origin === publicOrigin
      && target.pathname.endsWith(`/f/payment/${formId}/result`)
  })
  return Promise.all([result, order])
}

async function checkOnsiteResult(page, response, post, amount, score) {
  const order = await readData(response, '现场付款查单')
  requireValue(order.order_no, post.order_no, '现场付款订单号')
  requireValue(String(order.form_id), String(post.form_id), '现场付款表单')
  requireValue(String(order.submission_id), String(post.submission_id), '现场付款答卷')
  requireValue(order.payment_method, 'onsite', '订单付款方式')
  requireValue(order.payment_status, 'pending', '现场付款应待确认')
  requireValue(order.submission_status, 'pending_payment', '现场付款答卷状态')
  requireValue(order.currency, 'HKD', '订单币种')
  requireValue(Number(order.actual_amount), amount, '按实际报名人数计算订单总金额')
  const url = new URL(page.url())
  expect(url.pathname, '现场付款结果页路径').toMatch(/\/form\/payment-result\/?$/)
  expect(url.searchParams.get('f_order_no'), '付款页订单号').toBe(post.order_no)
  const screen = page.locator('[data-submit-success-screen]')
  await flowExpect(screen, '现场付款结果应显示唯一有效视图').toHaveAttribute('data-submit-status', 'success', { timeout: scaleTimeout(30_000) })
  await expect(screen.getByRole('heading', { level: 1 }), '待确认付款标题')
    .toHaveText(/^(已提交\s*待(?:确认|確認)付款|Submitted, awaiting payment confirmation)$/i)
  if (Number(post.show_submission_status_text) === 2) {
    await expect(screen.locator('h1 + p'), '关闭反馈提示后应隐藏现场付款指引').toHaveCount(0)
  } else {
    await expect(screen.locator('h1 + p'), '现场付款指引').toContainText(/现场支付|現場付款|on-site payment/i)
  }
  await expect(screen, '结果页订单号').toContainText(post.order_no)
  await expect(screen, '结果页现场付款方式').toContainText(order.payment_method_text)
  await expect(screen, '结果页应付金额').toContainText(`HK$${amount.toFixed(2)}`)
  await expect(screen.locator('[data-submission-score] > span').last(), '付款结果页答卷得分').toHaveText(score)
}

async function checkResult(page, registration, post, pending, drain, data, expectedScore, tier) {
  const { activity, participantCount } = registration
  const { formId } = activity
  const expectedStatus = activity.payment ? 'pending_payment' : 'enrolled_success'
  requireValue(post.submission_status, expectedStatus, '公开报名提交业务状态')
  requireValue(String(post.form_id), formId, '报名响应应关联本次活动表单')
  requireValue(Number(post.revision_no), activity.revisionNo, '报名响应应关联本次发布版本')
  if (activity.payment) flowExpect(post.order_no, '现场付款应创建订单').toMatch(/\S/)
  assertSubmissionScore(post, expectedScore, '活动报名')
  const submissionId = String(post.submission_id ?? post.id ?? '')
  flowExpect(submissionId, '报名应返回新答卷 ID').toMatch(/\S/)
  flowExpect(/^[a-f0-9]{64}$/.test(post.result_token ?? ''), '报名应签发有效的结果凭证').toBe(true)
  const feedback = registration.form.settings.systemFeedback
  if (feedback) requireValue(post.show_submission_status_text, feedback.enabled, '报名结果系统反馈开关')
  const check = async ([response, order]) => {
    const detail = await assertSubmissionResultRead(response, { formId, submissionId, credential: post.result_token, postData: post, expectedStatus, expectedScore })
    if (activity.payment) {
      await checkOnsiteResult(page, order, post, tier.price * participantCount, expectedScore)
    } else {
      const visibleId = await assertVisibleSubmissionResult(page, formId, { statusData: post, expectedScore })
      requireValue(visibleId, submissionId, '报名结果页应属于本次答卷')
    }
    await checkFeedback(page, registration.form.settings, detail)
    expect(detail.participants?.slice().sort(), '报名结果页应只列出本次参与者').toEqual([data.username, data.groupUsername].slice(0, participantCount).sort())
    expect(Number(detail.submission.revision_no), '结果页答卷版本').toBe(activity.revisionNo)
    expect(page.url().includes('result_token='), '结果凭证不应保留在地址栏').toBe(false)
    await drain()
  }
  await check(await pending)
  const [refreshed] = await Promise.all([waitForResult(page, registration), page.reload({ waitUntil: 'domcontentloaded' })])
  await check(refreshed)
  return submissionId
}

async function checkRejected(page, submission, expected, quotaMessage, url, tier) {
  const { body, response } = submission
  const label = { quota: '名额不足', duplicate: '重复报名', soldOut: '票档售罄' }[expected]
  requireValue(response.status(), 200, `${label}请求 HTTP 状态`)
  const code = Number(body?.code)
  if (expected === 'quota') {
    assertSubmissionQuotaRejection(submission, { message: quotaMessage })
  } else if (expected === 'soldOut') {
    requireValue(code, 40004, '库存不足应禁止新增')
    flowExpect(body.message, '售罄提示应指向本次票档').toContain(tier.label)
    expect(body.message, '票档库存耗尽提示').toMatch(/售罄|sold out/i)
  } else {
    requireValue(code, 90005, '重复报名必须按手机号拦截')
  }
  flowExpect(body.message, `${label}应有明确提示`).toMatch(/\S/)
  requireValue(Boolean(body.data?.submission_id || body.data?.id || body.data?.order_no || body.data?.result_token), false, `${label}不得新增答卷或签发凭证`)
  await expect(page.getByText(body.message, { exact: true }).first(), `${label}页面提示与接口一致`).toBeVisible({ timeout: scaleTimeout(5000) })
  await expect(page, `${label}应停留在报名页`).toHaveURL(url)
  await expect(page.locator('[data-submit-status="success"]'), `${label}不能显示报名成功`).toHaveCount(0)
  return { reason: expected, code, message: body.message }
}

async function attemptRegistration(options, browser, registration, data, expected, attempt, read, before) {
  const { signal, logger, artifactWriter, apiBaseUrl, ignoreHTTPSErrors, recordApiResponse, recordResourceResponse } = options
  const { activity, form, publicOrigin, url, participantCount } = registration
  const { formId, payment } = activity
  const context = await browser.newContext({ ignoreHTTPSErrors, locale: activity.adminLocale, viewport: { width: 1440, height: 1000 } })
  const syncResults = []
  const observer = attachNetworkObserver(context, {
    initialPhase: '打开活动报名页',
    onResourceResponse: recordResourceResponse,
    onApiResponse(entry) {
      recordApiResponse?.(entry)
      if (!payment || !entry.url?.includes(`/f/payment/${formId}/submissions/`) || !entry.url.includes('/sync')) return
      syncResults.push({ status: entry.status, code: entry.responseBody?.code, message: entry.responseBody?.message })
    },
  })
  let page
  let stopPreserving = async () => {}
  let validationCount = 0
  let submissionCount = 0
  const leaks = []
  const submissionPath = `/f/form/${formId}/submission`
  const drain = async () => flowExpect(await waitForPageResponsesBeforeNavigation(page, observer,
    { origins: [publicOrigin], timeoutMs: scaleTimeout(45_000), signal, logger }), '报名页请求与资源必须完成').toBe(true)
  try {
    await observer.ready
    page = await context.newPage()
    observeUiReadiness(page)
    page.setDefaultTimeout(scaleTimeout(30_000))
    page.setDefaultNavigationTimeout(scaleTimeout(60_000))
    context.on('request', request => {
      const target = new URL(request.url())
      if (request.headers().authorization) leaks.push(target.pathname)
      if (target.origin !== publicOrigin || request.method() !== 'POST') return
      if (target.pathname.endsWith(submissionPath)) submissionCount++
      if (target.pathname.endsWith(`${submissionPath}/validate-page`)) validationCount++
    })
    const { body, contract, stock } = await loadPage(page, registration, options, before)
    const choices = contract.optionValues
    const ranking = Object.keys(choices.ranking)
    data.nameTitle = Object.keys(choices.nameTitle)[0]
    data.radio = Object.keys(choices.radio)[0]
    data.checkbox = Object.keys(choices.checkbox)
    data.select = Object.keys(choices.select)[1]
    data.ranking = [ranking[1], ranking[0], ranking[2]]
    const fixtures = await createUploadFixtures(data.runId, artifactWriter)
    const enhancements = form.settings.enhancements ?? { choices: createChoiceEnhancementContract(form.items) }
    const { choiceSupplements, pageValidationChecks } = await fillPublishedPages({
      page, publicOrigin, apiBaseUrl, signal, logger, networkObserver: observer,
      setAttemptPhase: label => observer.setPhase(`第 ${attempt} 次报名 · ${label}`),
      data, fixtures, publishedConfigBody: body, publishedContract: contract, linkedFormContract: form,
      enhancements, attempt, activity: true, getSubmissionCount: () => submissionCount, getValidationCount: () => validationCount,
    })
    await checkAgreement(page, form.settings)
    const useLimitedTier = expected === 'soldOut' || (expected === 'success' && before.used === 0)
    const tier = payment && (useLimitedTier ? payment.tiers.find(item => item.quantity === participantCount) : payment.tiers[0])
    const submit = payment ? await selectTickets(page, payment, tier, participantCount) : page.locator('.fb-runtime-submit-button-wrap button.fb-runtime-submit-button')
    requireValue(submissionCount, 0, '必填校验和选择票档不得提前提交')
    throwIfRunAborted(signal)
    stopPreserving = await preserveMutationResponseBeforeNavigation(page, { origin: publicOrigin, path: submissionPath })
    const pending = expected === 'success' ? waitForResult(page, registration) : null
    pending?.catch(() => undefined)
    const submission = await waitForPublicMutation(page, publicOrigin, submissionPath, () => clickWhenReady(submit),
      '公开活动报名', { expectBusinessSuccess: false })
    const payload = parseSubmissionRequestPayload(submission.response.request())
    requireValue(submissionCount, 1, '每次报名只能发送一次最终请求')
    expect(Number(payload.revision_no), '提交请求活动版本').toBe(activity.revisionNo)
    assertSubmittedChannel(payload, form.settings.channel)
    assertSupplementPayload(payload.answers, choiceSupplements)
    assertSubmissionPayload(payload, data, contract)
    if (payment) {
      requireValue(payload.payment?.payment_method, 'onsite', '仅允许提交现场付款')
      const tickets = payload.answers[payment.itemKey]
      expect(tickets, '仅购买一种票档').toHaveLength(1)
      expect(tickets?.[0]?.value, '提交票档标识').toBe(tier.value)
      expect(Number(tickets?.[0]?.quantity), '提交票档购买数量').toBe(participantCount)
      expect(payload.payment.payment_channel, '现场付款无线上渠道').toBeUndefined()
    }
    const rejection = expected === 'success' ? null : await checkRejected(page, submission, expected,
      body.data.form.submit_config.submission_quota.message, url, tier)
    if (rejection) {
      rejection.artifact = await artifactWriter.captureScreenshot(page, `screenshots/activity-${expected}.png`,
        { fullPage: true, animations: 'disabled' })
    }
    const after = await snapshot(read, registration, `第 ${attempt} 次提交后`)
    const latest = await readData(await context.request.get(`${publicOrigin}/api/f/form/${formId}?skip_visit=1`), '报名后公开库存回读')
    if (rejection) {
      requireValue(after.submissions, before.submissions, '拦截后答卷 ID 集合应保持一致')
      requireValue(after.ids, before.ids, '拦截后报名记录应保持一致')
      requireValue(after.used, before.used, '拦截后不得额外扣减名额')
      expect(choiceStock(latest), '报名拦截不得占用选择题余量').toEqual(stock)
      await drain()
      return { rejection, after }
    }
    if (String(submission.body?.code) !== '0') {
      const added = after.submissions.filter(id => !before.submissions.includes(id))
      logger('error', '公开报名返回异常，已独立回读答卷、报名和名额', {
        formId, code: submission.body?.code, added, newEnrollments: after.ids.length - before.ids.length,
        usedBefore: before.used, usedAfter: after.used,
      })
    }
    requireValue(String(submission.body?.code), '0', `公开报名必须成功，${submission.body?.message ?? '响应缺失'}`)
    assertStockChange(stock, choiceStock(latest), payload.answers, '报名成功')
    const score = expectedSubmissionScore(enhancements.choices, payload.answers)
    const submissionId = await checkResult(page, registration, submission.body.data, pending, drain, data, score, tier)
    if (form.settings.enhancements) {
      const [resultResponse] = await pending
      await inspectPublicEnhancements({ page, browser, formId, submissionId, submissionBody: submission.body,
        resultResponse, enhancements, data, supplements: choiceSupplements, artifactWriter, networkObserver: observer,
        signal, logger, ignoreHTTPSErrors,
        activityStats: {
          title: activity.title, before: body.data.result_display, answers: payload.answers,
          pendingPayment: Boolean(payment),
          completed: new Set(after.rows.map(row => row.form_submission_id)).size,
        },
      })
    }
    const enrollmentIds = await checkParticipants(read, registration, before, after, submissionId, data, score)
    const submissionAssertions = createSubmissionAssertions(activity.title, data, contract.fieldKeys)
    if (participantCount === 1) {
      submissionAssertions.groupContactName = ''
      delete submissionAssertions.fields['姓名[2]']
      delete submissionAssertions.fieldIdentities['姓名[2]']
    }
    if (score !== undefined) submissionAssertions.totalScore = score
    if (form.settings.enhancements) {
      submissionAssertions.choiceSupplements = Object.fromEntries(Object.keys(choiceSupplements)
        .map(key => [key, { ...payload.answers[key].supplements }]))
    }
    submissionAssertions.attachmentFilename = fixtures.filePath.split(/[\\/]/).pop()
    const { order_no: orderNo } = submission.body.data
    await checkStoredSubmission(read, registration, submissionId, data, score, submissionAssertions, tier, orderNo)
    // 仅在公开查单和后台详情都已确认是本次待收款订单后，允许已知的现场支付同步差异。
    for (const { status, code, message } of syncResults) {
      requireValue(status, 200, '现场付款同步 HTTP 状态')
      if (Number(code) === 40001 && /^(?:支付订单不存在|支付訂單不存在|付款訂單不存在|Payment order does not exist)[。.]?$/i.test(message)) {
        logger('warning', '现场付款同步提示支付订单不存在，公开查单和后台均确认待收款', { formId, code })
      } else {
        requireValue(String(code), '0', '现场付款同步业务码应成功')
      }
    }
    return { submissionId, enrollmentIds, orderNo, after, submissionAssertions, pageValidationChecks }
  } catch (error) {
    if (page && !signal?.aborted) {
      const artifact = await artifactWriter.captureScreenshot(page, `screenshots/活动报名-${attempt}-${Date.now()}.png`,
        { fullPage: true, mask: [page.locator('[data-submit-success-screen] img')] }).catch(() => null)
      logger('error', '公开报名校验失败', { artifact, expected, submissionCount })
    }
    throw error
  } finally {
    expect(leaks, '公开报名页请求不得携带后台 Token').toEqual([])
    await observer.stop({ signal })
    await stopPreserving()
    await context.close().catch(() => undefined)
  }
}

// 供后台取消报名后复测。read 接收 /activity/... 等相对路径，返回已解包的后台 data。
export async function repeatPublicEnrollment(options, { browser, read, expected, username, mobile, groupMobile }) {
  const registration = resolveRegistration(options)
  const before = await snapshot(read, registration, '再次报名前')
  const data = createTestData()
  if (username) data.username = username
  if (mobile) data.mobile = mobile
  if (groupMobile) data.groupMobile = groupMobile
  flowExpect(['success', 'duplicate', 'quota'], '再次报名须指定期望结果').toContain(expected)
  const result = await attemptRegistration(options, browser, registration, data, expected, 1, read, before)
  return {
    submissionId: result.submissionId ?? null, enrollmentIds: result.enrollmentIds ?? [],
    rejection: result.rejection, submissionAssertions: result.submissionAssertions,
    remainingBefore: before.remaining, remainingAfter: result.after.remaining,
  }
}

export async function run(options) {
  const { apiBaseUrl, extraHTTPHeaders, signal, logger, ignoreHTTPSErrors } = options
  const registration = resolveRegistration(options)
  const { activity, sessions, participantCount } = registration
  const { formId, activityId, activityCode } = activity
  throwIfRunAborted(signal)
  const browser = await launchGoogleChrome()
  const stop = closePlaywrightOnAbort(signal, () => ({ browser }), { logger })
  try {
    const admin = await browser.newContext({ ignoreHTTPSErrors })
    const read = async path => {
      throwIfRunAborted(signal)
      const response = await admin.request.get(`${apiBaseUrl.replace(/\/$/, '')}/be/form/${formId}${path}`, {
        headers: { Authorization: extraHTTPHeaders.Authorization }, maxRedirects: 0,
      })
      return readData(response, `后台活动 ${path || '表单'}`)
    }
    const detail = await read('/activity')
    requireValue(String(detail.activity.id), activityId, '正式活动 ID')
    requireValue(String(detail.activity.form_id), formId, '正式活动必须关联创建步骤的报名表')
    requireValue(detail.activity.activity_code, activityCode, '正式活动编号')
    requireValue(detail.activity.title, activity.title, '正式活动标题应匹配创建步骤')
    requireValue(detail.activity.enrollment_type, activity.enrollmentType, '正式活动报名方式与发布结果一致')
    requireValue(Number(detail.activity.enrollment_quota), activity.quota, '正式活动总名额与发布结果一致')
    requireValue(detail.activity.status, 'published', '正式活动状态')
    const before = await snapshot(read, registration, '报名前')
    await waitForSignupStart(activity.signupStart, { signal, logger })
    logger('info', '活动报名基线已读取', { activityCode, remaining: before.remaining, sessions: sessions.length })
    const data = createTestData()
    const first = before.remaining >= participantCount
      ? await attemptRegistration(options, browser, registration, data, 'success', 1, read, before) : null
    const current = first?.after ?? before
    const expected = current.remaining < participantCount ? 'quota' : 'duplicate'
    const second = createTestData()
    if (expected === 'duplicate') {
      if (participantCount === 1) second.mobile = data.mobile
      else second.groupMobile = data.groupMobile
    }
    logger('info', expected === 'quota' ? '验证整份报名超过剩余名额' : '验证手机号重复报名', { remaining: current.remaining, participantCount })
    const { rejection } = await attemptRegistration(options, browser, registration, second, expected, first ? 2 : 1, read, current)
    let stockCheck
    if (activity.payment && before.used === 0 && expected === 'duplicate') {
      logger('info', '独立报名者再次购买已售罄的票档，校验库存拦截')
      const third = await attemptRegistration(options, browser, registration, createTestData(), 'soldOut', 3, read, current)
      stockCheck = third.rejection
    }
    const status = first ? (activity.payment ? 'pending_payment' : 'enrolled') : 'quota_blocked'
    const enrollmentContract = { formId, activityId, activityCode, status, enrollmentType: activity.enrollmentType, participantCount: first ? participantCount : 0, enrollmentIds: first?.enrollmentIds ?? [],
      submissionId: first?.submissionId ?? null, orderNo: first?.orderNo, sessionIds: sessions.map(item => item.sessionId),
      quota: activity.quota, remainingBefore: before.remaining, remainingAfter: current.remaining, rejection, stockCheck }
    logger('success', '已核对报名记录、场次及名额', enrollmentContract)
    return { ...enrollmentContract, enrollmentContract, submissionAssertions: first?.submissionAssertions ?? {},
      pageValidationChecks: first?.pageValidationChecks }
  } finally {
    if (!await stop()) await closePlaywrightHandles({ browser }, { logger })
  }
}
