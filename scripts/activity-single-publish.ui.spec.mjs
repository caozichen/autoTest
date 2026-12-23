import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { publicOriginForSite } from '../shared/form-environment.mjs'
import { closePlaywrightHandles, closePlaywrightOnAbort, throwIfRunAborted } from './playwright-run-control.mjs'
import { addPaymentTiers, checkTiers, checkPaymentMethod, checkPaymentStocks, configureOnsitePayment } from './support/activity-payment.mjs'
import { buildSchedule, configureSlots, waitForSignupStart } from './support/activity-schedule.mjs'
import { assertAuditTemplates, PUBLISH_APPROVAL_BUTTON } from './support/form-audit-checks.mjs'
import { assertActivityPublication, assertActivityAuditConfig, activityAuditCopy } from './support/activity-audit.mjs'
import { resolveAdminLocale } from './support/admin-locale.mjs'
import { attachNetworkObserver } from './support/api-response-recorder.mjs'
import { expect as flowExpect, scaleTimeout } from './support/environment-timeouts.mjs'
import { observeFormEditTokens } from './support/form-edit-token-observer.mjs'
import { assertStoredDesignerContent, assertPublicDesignerContent } from './support/form-designer-rich-content.mjs'
import { createChoiceEnhancementContract, assertChoiceEnhancementPersistence } from './support/form-enhanced-settings.mjs'
import { selectOption } from './form-lpxavn-submit.ui.spec.mjs'
import { createFormLinkContract, firstFormCode, isSystemItem } from './support/form-link-contract.mjs'
import { getFormListRecords } from './support/form-list-response.mjs'
import { publishFormFromDesigner } from './support/form-navigation.mjs'
import { configurePostCollectionSettings, assertStoredSettings } from './support/form-post-collection-settings.mjs'
import { inspectSettingsPreview } from './support/form-settings-preview.mjs'
import { launchGoogleChrome } from './support/google-chrome.mjs'
import { preserveMutationResponseBeforeNavigation, readResponseText } from './support/navigation-response-body.mjs'
import { expect } from './support/recorded-expect.mjs'
import { resolveChannelFormUrl } from './support/submission-search-samples.mjs'
import { clickWhenReady, observeUiReadiness, waitForUiReady } from './support/ui-readiness.mjs'
import {
  CONTACT_PRESET_TYPES, DEFAULT_HEADER_IMAGE_PATH, EXPECTED_SERVER_FIELD_SEQUENCE, REQUIRED_FIELD_TYPES,
  assertSavedPayloads, assertOnlySavedImageReferencesChanged, designAllFields, shanghaiDateParts, addLocalDays,
  dismissFormOnboarding, withGenderField, ensureHeaderImage, ensureIgnoreStrategyInSettings, fetchFormDetail, ensureFieldRequired, requireGroupKey,
  inspectBusinessResponse, uploadImageThroughBrowser, uploadHeaderImageAndApplyTheme, waitForDesignerBootstrap,
} from './form-all-fields-publish.ui.spec.mjs'

const START = '09:00'
const END = '11:00'
const ACTIVITY_HEADER_IMAGE_PATH = fileURLToPath(new URL('./fixtures/activity-header.png', import.meta.url))
const ACTIVITY_FIELDS = withGenderField(EXPECTED_SERVER_FIELD_SEQUENCE)
const REGION_KEYS = ['province_id', 'city_id', 'district_id']
const REGION_CODES = ['810000', '810200000000', '810205000000']
const SAMPLES = {
  'zh-HK': {
    title: '自動化單次活動', channel: '活動測試', inputTitle: '參加活動的原因', address: '自動化測試活動室', remark: '單次活動工作坊',
    subtitle: '免費單次活動，請填寫報名者聯絡資料。', subject: '報名確認',
    message: (date, address) => `已收到你的報名。活動時間為 ${date} ${START} 至 ${END}，地點為${address}。`,
  },
  'zh-CN': {
    title: '自动化单次活动', channel: '活动测试', inputTitle: '参加活动的原因', address: '自动化测试活动室', remark: '单次活动工作坊',
    subtitle: '免费单次活动，请填写报名人联系资料。', subject: '报名确认',
    message: (date, address) => `已收到你的报名。活动时间为 ${date} ${START} 至 ${END}，地点为${address}。`,
  },
  'en-US': {
    title: 'Single activity', channel: 'Test', inputTitle: 'Reason for attending', address: 'Automation Test Room', remark: 'Workshop',
    subtitle: 'Free workshop. Please enter participant contact details.', subject: 'Registration confirmed',
    message: (date, address) => `We received your registration for ${date}, ${START} to ${END}, at ${address}.`,
  },
}

export function activitySample(variables, locale, publishedDate) {
  const quota = Number(variables.ACTIVITY_QUOTA ?? 10)
  if (!Number.isSafeInteger(quota) || quota < 1) throw new Error('活动名额必须为正整数')
  const enrollmentType = variables.ACTIVITY_ENROLLMENT_TYPE ?? 'multiple'
  if (!['self', 'multiple'].includes(enrollmentType)) throw new Error('报名方式应为 self 或 multiple')
  const timestamp = Date.now()
  const date = publishedDate ?? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Hong_Kong' })
    .format(timestamp + 7 * 86_400_000)
  const scenario = variables.ACTIVITY_SCENARIO ?? 'single_free'
  const durationMode = variables.ACTIVITY_DURATION_MODE ?? 'fixed'
  const collectGender = variables.ACTIVITY_COLLECT_GENDER ?? 'false'
  if (!['true', 'false'].includes(String(collectGender))) throw new Error('ACTIVITY_COLLECT_GENDER 应为 true 或 false')
  const signature = variables.ACTIVITY_REQUIRE_SIGNATURE ?? 'true'
  if (!['single_free', 'recurring_free', 'single_onsite'].includes(scenario)) throw new Error(`未知活动场景 ${scenario}`)
  if (!['fixed', 'none', 'checkinout'].includes(durationMode)) throw new Error(`未知参与时长模式 ${durationMode}`)
  if (!['true', 'false'].includes(signature)) throw new Error('手写签名参数应为 true 或 false')
  const recurring = scenario === 'recurring_free'
  const onsite = scenario === 'single_onsite'
  const content = { ...SAMPLES[locale] }
  if (recurring) {
    content.title = { 'zh-HK': '自動化週期活動', 'zh-CN': '自动化周期活动', 'en-US': 'Recurring activity' }[locale]
    content.subtitle = { 'zh-HK': '請查看各節日期及地點。', 'zh-CN': '请查看各节日期及地点。', 'en-US': 'Check the dates and locations for each session.' }[locale]
    content.remark = { 'zh-HK': '週期工作坊', 'zh-CN': '周期工作坊', 'en-US': 'Workshop series' }[locale]
    content.message = () => `${content.title} · ${content.subtitle}`
  } else if (onsite) {
    content.title = { 'zh-HK': '自動化現場付款活動', 'zh-CN': '自动化现场付款活动', 'en-US': 'Pay on site' }[locale]
    content.subtitle = { 'zh-HK': '請選擇票種，於現場付款。', 'zh-CN': '请选择票种，现场付款。', 'en-US': 'Choose a ticket and pay on site.' }[locale]
  }
  const fields = [...ACTIVITY_FIELDS]
  const groupTypes = enrollmentType === 'self' ? ['input'] : CONTACT_PRESET_TYPES
  fields.splice(fields.indexOf('field_group') + 1, CONTACT_PRESET_TYPES.length, ...groupTypes)
  if (onsite) fields.push('payment')
  const sample = {
    fields, groupTypes,
    scenario, recurring, onsite, enrollmentType, durationMode, requireSignature: signature === 'true',
    activityType: recurring ? 'recurring' : 'single',
    collectGender: String(collectGender) === 'true',
    ...content, locale, date, quota, requestedLanguage: locale.replace('-', '_'),
    title: `${content.title}-${timestamp}`,
    channelName: `${content.channel}-${randomUUID().slice(0, 8)}`,
  }
  return { ...sample, ...buildSchedule(sample) }
}

// 分项记录业务结果。仅在发布前汇总会改变报名行为的错误，发布后继续独立核对各项。
function checkValue(actual, expected, label, blockers) {
  expect(actual, label).toEqual(expected)
  if (blockers && !isDeepStrictEqual(actual, expected)) blockers.push(label)
}

function requireValue(actual, expected, label) {
  checkValue(actual, expected, label)
  flowExpect(actual, label).toEqual(expected)
}

function waitForResponse(page, method, path, { matches = () => true, origin = new URL(page.url()).origin } = {}) {
  const pending = page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === method && url.origin === origin
      && url.pathname.replace(/^\/api(?=\/)/, '') === path && matches(url)
  }, { timeout: scaleTimeout(45_000) })
  // 前一次保存失败时，后续请求可能不会发出，提前接住等待超时。
  pending.catch(() => undefined)
  return pending
}

async function readSuccess(response, label) {
  expect(response.ok(), `${label} HTTP 状态应成功`).toBe(true)
  const text = await readResponseText(response)
  let body
  try {
    body = JSON.parse(text)
  } catch {
    expect(false, `${label}应返回有效 JSON`).toBe(true)
    throw new Error(`${label}无法解析响应，无法继续操作`)
  }
  expect(String(body?.code), `${label}应返回成功业务码`).toBe('0')
  flowExpect(response.ok() && String(body?.code) === '0' && Boolean(body?.data),
    `${label}失败，${body?.message || '未获得有效业务数据'}`).toBe(true)
  return body
}

function requireId(value, label) {
  const id = String(value ?? '').trim()
  requireValue(/^(?!0+$)[\w-]+$/.test(id), true, `${label}必须有效`)
  return id
}

async function createActivity(page, siteBaseUrl, sample) {
  const origin = new URL(siteBaseUrl).origin
  await page.goto(`${origin}/form-activity/index?type=activity`, { waitUntil: 'domcontentloaded' })
  await dismissFormOnboarding(page)
  const card = page.locator('.option-card[role="button"]').filter({ hasText: /从空白活动开始|從空白活動開始|Start from a blank activity/i })
  await flowExpect(card, '当前机构须开放空白活动创建入口').toBeVisible({ timeout: scaleTimeout(45_000) })
  const entry = { 'zh-CN': '从空白活动开始', 'zh-HK': '從空白活動開始', 'en-US': 'Start from a blank activity' }
  await expect(card, `活动后台语言 ${sample.locale} 创建入口应匹配`).toContainText(entry[sample.locale])
  const stopPreserving = await preserveMutationResponseBeforeNavigation(page, { origin, path: '/be/form' })
  try {
    const [response] = await Promise.all([
      waitForResponse(page, 'POST', '/be/form'),
      clickWhenReady(card),
    ])
    const created = await readSuccess(response, '创建空白活动')
    const formId = requireId(created.data.id, '活动表单 ID')
    const payload = response.request().postDataJSON()
    requireValue(payload.ability, 'activity', '必须创建活动类型的表单')
    requireValue(payload.source_language, sample.requestedLanguage, '活动创建请求原文语言应匹配后台语言')
    await page.waitForURL(url => url.origin === origin && url.pathname === '/form-activity/settings'
      && url.searchParams.get('id') === formId && url.searchParams.get('type') === 'activity')
    return formId
  } finally {
    await stopPreserving()
  }
}

async function selectActivityDate(page, date) {
  const trigger = page.locator('.activity-config__compact-field').getByRole('button', {
    name: /^(年\s*\/\s*月\s*\/\s*日|YYYY\s*\/\s*MM\s*\/\s*DD)$/i,
  })
  await clickWhenReady(trigger.first())
  await selectCalendarDay(page, date)
  await flowExpect(page.locator('.activity-config__compact-field').getByRole('button', { name: date, exact: true }),
    '活动日期必须回显').toBeVisible()
}

async function selectCalendarDay(page, date) {
  const overlay = page.locator('[data-fb-date-overlay]:visible')
  const [year, month, day] = date.split('-').map(Number)
  const heading = overlay.getByText(/^(?:\d{4}\s*年\s*\d{1,2}\s*月|\d{1,2}\s*\/\s*\d{4})$/)
  const target = new RegExp(`^(?:${year}\\s*年\\s*0?${month}\\s*月|0?${month}\\s*\\/\\s*${year})$`)
  // 周期结束日期可能跨年，依据当前日历标题计算翻页次数。
  const parts = (await heading.innerText()).match(/\d+/g).map(Number)
  const [shownYear, shownMonth] = parts[0] > 12 ? parts : parts.reverse()
  const offset = (year - shownYear) * 12 + month - shownMonth
  const arrow = offset < 0 ? 'left' : 'right'
  for (let i = 0; i < Math.abs(offset); i++) {
    await clickWhenReady(overlay.locator(`button:has(svg.lucide-chevron-${arrow})`))
  }
  await flowExpect(heading, '活动日历应切换到目标年月').toHaveText(target)
  // 日历按周一开始补齐首尾两周，以日历位置区分相邻月份的同名日期。
  const firstWeekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7
  const cell = overlay.getByRole('button', { name: /^\d{1,2}$/ }).nth(firstWeekday + day - 1)
  await flowExpect(cell, '活动日历目标日期应匹配').toHaveText(String(day))
  await clickWhenReady(cell)
  return overlay
}

async function configureSignupPeriod(page, sample) {
  const limited = page.locator('label').filter({ hasText: /^\s*(限定时间|限定時間|Limited time)\s*$/i })
  await clickWhenReady(limited.getByRole('radio'))
  const fields = page.locator('.activity-config__compact-field button').filter({ hasText: /年.*(?:时|時)|YYYY.*HH/i })
  await flowExpect(fields, '限定报名时间应提供开始和结束两个控件').toHaveCount(2)
  const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Hong_Kong', dateStyle: 'short', timeStyle: 'short' })
  const now = Date.now()
  sample.signupStart = `${dateFormat.format(now + 120_000)}:00`
  sample.signupEnd = `${dateFormat.format(now + 5 * 86_400_000).split(' ')[0]} 23:59:59`
  for (const value of [sample.signupStart, sample.signupEnd]) {
    // 选择后按钮文本变为时间，剩下的占位控件即为下一个时间输入。
    await clickWhenReady(fields.first())
    const [date, time] = value.split(' ')
    const overlay = await selectCalendarDay(page, date)
    const parts = time.split(':')
    for (const [index, column] of ['hour', 'minute', 'second'].entries()) {
      await clickWhenReady(overlay.locator(`[data-column="${column}"]`).getByRole('button', { name: parts[index], exact: true }))
    }
    await clickWhenReady(overlay.getByRole('button', { name: /^(确定|確認|确认|確定|OK|Confirm)$/i }))
    await expect(page.getByRole('button', { name: value, exact: true }), '报名时间应回显到秒').toBeVisible()
  }
}

async function readRegion(page, language) {
  const response = await page.request.get(new URL('/api/area/tree', page.url()).href, { headers: { language } })
  flowExpect(response.ok(), '活动地区树应可读取').toBe(true)
  const body = await response.json()
  requireValue(String(body.code), '0', '地区树应读取成功')
  let nodes = body.data
  return REGION_CODES.map(code => {
    const node = nodes?.find(item => String(item.token) === code)
    flowExpect(node?.name, `地区树应包含 ${code}`).toBeTruthy()
    nodes = node.child_list
    return { id: requireId(node.id, `地区 ${code}`), name: node.name }
  })
}

async function configureLocation(page, sample) {
  sample.region = await readRegion(page, sample.requestedLanguage)
  const address = page.getByPlaceholder(/^(输入详细地址|輸入詳細地址|Enter detailed address)$/)
  const region = page.locator('.activity-config__compact-field').filter({ has: address }).locator('[role="combobox"]')
  await flowExpect(region, '活动地点应提供省市区三级选择').toHaveCount(3)
  for (const [index, node] of sample.region.entries()) {
    await selectOption(page, region.nth(index), node.name, `活动地点 ${REGION_KEYS[index]}`)
  }
  await address.fill(sample.address)
  await expect(address, '活动详细地址应完整回显').toHaveValue(sample.address)
  sample.fullAddress = [...sample.region.map(node => node.name), sample.address].join('/')
}

async function configureAttendance(page, sample) {
  const labels = {
    fixed: /按固定时长|按固定時長|Fixed duration/i,
    none: /不统计|不統計|Do not track/i,
    checkinout: /按签到签退|按簽到簽退|By check-in and check-out/i,
  }
  const duration = page.locator('label').filter({ hasText: labels[sample.durationMode] })
  await clickWhenReady(duration.getByRole('radio'))
  if (sample.durationMode === 'fixed') {
    const hours = duration.locator('input[type="number"]')
    await hours.fill('2')
    await hours.blur()
    await expect(hours, '活动每场固定参与时长应为两小时').toHaveValue('2')
  }
  const signature = page.locator('label').filter({ hasText: /^\s*(需要|Required)\s*$/i }).getByRole('radio')
  await expect(signature, '活动签到默认应要求手写签名').toBeChecked()
  if (!sample.requireSignature) {
    await clickWhenReady(page.locator('label').filter({ hasText: /^\s*(不需要|Not required)\s*$/i }).getByRole('radio'))
  }
  await flowExpect(signature, '手写签名要求应符合配置').toBeChecked({ checked: sample.requireSignature })
}

function checkSchedule(data, sample, label, blockers, enrollmentType = sample.enrollmentType) {
  const { activity, slots } = data
  const check = (value, expected, field) => checkValue(value, expected, `${label} ${field}`, blockers)
  expect(activity.activity_code_type, `${label}应自动生成活动编号`).toBe('auto')
  check(activity.activity_type, sample.activityType, '活动类型')
  check(activity.enrollment_type, enrollmentType, '报名方式')
  check(activity.signup_start_time, sample.signupStart, '报名开始时间')
  check(activity.signup_end_time, sample.signupEnd, '报名结束时间')
  check(activity.duration_mode, sample.durationMode, '参与时长模式')
  if (sample.durationMode === 'fixed') check(Number(activity.fixed_duration_value), 2, '参与时长应为两小时')
  check(Number(activity.require_signature), sample.requireSignature ? 1 : 2, '签到手写签名要求')
  for (const [index, key] of REGION_KEYS.entries()) {
    check(activity.location?.[key], sample.region[index].id, `活动地点 ${key}`)
  }
  check(activity.activity_start_date, sample.date, '活动开始日期')
  check(activity.activity_end_date, sample.endDate, '活动结束日期')
  check(activity.location?.place_type, 'indoor', '活动地点类型')
  check(activity.location?.address, sample.address, '活动详细地址')
  check(Number(activity.enrollment_quota), sample.quota, '报名名额')
  check(Number(activity.allow_repeat_enrollment), 2, '应禁止重复报名')
  check(activity.duplicate_check_rules, ['mobile'], '应按手机号判重')
  expect(activity.signin_time_limit_type, `${label}签到时间默认不限`).toBe('unlimited')
  const methods = Array.isArray(activity.signin_methods)
    ? activity.signin_methods.filter(item => Number(item.enabled) === 1)
    : []
  expect(methods, `${label}启用的签到方式数量`).toHaveLength(3)
  for (const method of ['admin_manual', 'admin_scan', 'self_scan']) {
    expect(methods.some(item => item.method === method), `${label}应启用签到方式 ${method}`).toBe(true)
  }
  const ext = methods.find(item => item.method === 'self_scan')?.ext
  expect(Array.isArray(ext) ? [...ext].sort() : ext, `${label}自助签到应核对手机和邮箱`).toEqual(['email', 'mobile'])
  check(slots?.length, sample.slots.length, '时段总数')
  for (const [index, plan] of sample.slots.entries()) {
    const number = index + 1
    const slot = slots?.find(item => Number(item.slot_no) === number)
    const prefix = `时段 ${number}`
    check(Number(slot?.slot_no), number, `${prefix} 序号`)
    if (!slot) continue
    check(slot.slot_remark, plan.remark, `${prefix} 备注`)
    check(slot.date_select_type, plan.repeat ? 'repeat' : 'calendar', `${prefix} 日期选择方式`)
    if (plan.repeat) {
      for (const [key, value] of Object.entries(plan.repeat)) check(slot.repeated_rule?.[key], value, `${prefix} ${key}`)
    } else {
      check(slot.calendar_rule?.calendar_dates, plan.dates, `${prefix} 日期`)
    }
    expect(slot.slot_name, `${label}${prefix} 名称`).toMatch(new RegExp(`^(第 *${number} *[节節]|Session ${number})$`, 'i'))
    check(slot.locations?.length, plan.addresses.length, `${prefix} 地点数量`)
    for (const [i, address] of plan.addresses.entries()) {
      const location = slot.locations?.[i]
      const place = `${prefix} 地点 ${i + 1}`
      const title = index ? /^(自定义地址|自訂地址|Custom address)$/i : /^(活动地址|活動地址|Activity address)$/i
      expect(location?.title, `${label}${place} 标题`).toMatch(title)
      check(Number(location?.sort), i + 1, `${place} 排序`)
      check(location?.address, address, `${place} 详细地址`)
      check(location?.place_type, 'indoor', `${place} 地点类型`)
      for (const [level, key] of REGION_KEYS.entries()) check(location?.[key], sample.region[level].id, `${place} ${key}`)
    }
    checkTimes(slot.start_time, slot.end_time, plan, `${label}${prefix}`, blockers)
  }
}

function checkTimes(start, end, plan, label, blockers) {
  const normalizeTime = value => /^\d{2}:\d{2}:00$/.test(value) ? value.slice(0, 5) : value
  checkValue(normalizeTime(start), plan.start, `${label}开始时间`, blockers)
  checkValue(normalizeTime(end), plan.end, `${label}结束时间`, blockers)
}

async function configureActivity(page, formId, sample, read, blockers) {
  const next = page.getByRole('button', { name: /^(保存，下一步|儲存，下一步|Save and continue)$/i })
  await flowExpect(next, '活动配置应完成加载').toBeEnabled({ timeout: scaleTimeout(45_000) })
  const nextLabels = { 'zh-CN': '保存，下一步', 'zh-HK': '儲存，下一步', 'en-US': 'Save and continue' }
  await expect(next, `活动后台语言 ${sample.locale} 活动配置按钮应匹配`).toHaveText(nextLabels[sample.locale])
  await waitForUiReady(page)
  const initial = await read('activity', true)
  const activityId = requireId(initial.activity.id, '新建活动 ID')
  requireValue(String(initial.activity.form_id), formId, '新建活动必须关联当前表单')
  requireValue(initial.slots, [], '空白活动应没有已保存时段')
  requireValue(Boolean(initial.edit_token), true, '保存前必须取得活动草稿编辑令牌')
  await configureLocation(page, sample)
  await configureSignupPeriod(page, sample)
  await configureAttendance(page, sample)
  const quotaLabel = page.locator('label').filter({ hasText: /^\s*(限制名[额額]|Limited quota)\s*$/i })
  await clickWhenReady(quotaLabel.getByRole('radio'))
  await page.getByPlaceholder(/^(请输入名额数|請輸入名額數|Enter quota)$/).fill(String(sample.quota))
  if (sample.recurring) {
    // 机构可自定义两种活动的展示名称，按类型选项组及活动保存值验证切换。
    const tabs = page.getByRole('tablist').getByRole('tab')
    await flowExpect(tabs, '活动类型应有单次和周期两个选项').toHaveCount(2)
    await clickWhenReady(tabs.nth(1))
    await expect(tabs.nth(1), '切换为周期活动').toHaveAttribute('aria-selected', 'true')
  }
  await selectActivityDate(page, sample.date)
  if (sample.recurring) await selectActivityDate(page, sample.endDate)
  await configureSlots(page, sample, next)
  const [response] = await Promise.all([
    waitForResponse(page, 'PUT', `/be/form/${formId}/activity`),
    clickWhenReady(next),
  ])
  const saved = await readSuccess(response, '保存活动设定')
  const payload = response.request().postDataJSON()
  checkSchedule(payload, sample, '活动保存请求', blockers, 'self')
  expect(payload.expected_edit_token === initial.edit_token, '活动保存应使用当前草稿编辑令牌').toBe(true)
  requireValue(String(saved.data.activity_id), activityId, '保存后必须仍为本次活动')
  expect(saved.data.slot_count, '活动草稿保存后时段数').toBe(sample.slots.length)
  expect(saved.data.session_count, '活动草稿保存后展开场次数').toBe(sample.sessionCount)
  await page.waitForURL(url => url.pathname === '/form-activity/designer'
    && url.searchParams.get('id') === formId && url.searchParams.get('type') === 'activity')
  return activityId
}

async function configureSelfGroup(page, formId, logger) {
  // 收录题组联系人会启用代报名。本人报名用普通必填题覆盖题组增删和校验。
  const group = page.locator('.form-field[data-component-type="fieldGroup"][data-container-path=""]')
  await clickWhenReady(group)
  const key = requireGroupKey(await group.getAttribute('data-field-key'))
  const panel = group.locator('.field-panel').first()
  await flowExpect(panel, '题组子画布应可见').toBeVisible()
  await page.locator('button[data-component-type="input"]').dragTo(panel)
  const child = page.locator(`.form-field[data-component-type="input"][data-container-path="${key}"]`)
  await flowExpect(child, '仅本人报名题组应生成一项单行文本').toHaveCount(1)
  await ensureFieldRequired(page, 'input', logger, child)
}

async function designRegistrationForm(page, formId, sample, { choiceImage, headerImage }, logger, blockers, read) {
  const root = page.locator('.form-field[data-container-path=""]')
  await flowExpect(root, '本人报名应预置三道联系人题').toHaveCount(CONTACT_PRESET_TYPES.length)
  flowExpect(await root.evaluateAll(fields => fields.map(field => field.dataset.componentType)),
    '活动联系人顺序应为姓名、手机号、邮箱').toEqual(CONTACT_PRESET_TYPES)
  const name = root.first()
  await clickWhenReady(name)
  await expect(name, '姓名题应处于选中状态').toHaveClass(/\bfb-bg-selected\b/)
  const deleteButton = name.getByRole('button', { name: /^(删除|刪除|Delete)$/i, disabled: false })
  await expect(deleteButton, '活动预置姓名题应锁定删除操作').toHaveCount(0)
  await expect(page.locator('button[data-component-type="contactGroup"]'), '设计器应显示联系人快捷项').toBeVisible()
  const today = shanghaiDateParts()
  const endDate = addLocalDays(today, 30)
  const { richContent, radioOptionUploadIds } = await designAllFields({
    page, formId, title: sample.title, subtitle: sample.subtitle, inputTitle: sample.inputTitle,
    imagePath: choiceImage, today, endDate, logger, activity: true,
    configureGroup: sample.enrollmentType === 'self' ? configureSelfGroup : undefined,
  })
  if (!sample.collectGender) {
    await clickWhenReady(page.locator('.form-field[data-component-type="gender"][data-container-path=""]'))
    const toggle = page.locator('.fb-edit-aside label').filter({
      hasText: /是否收录联系人|是否收錄聯絡人|Collect contacts|Save to contacts/i,
    }).getByRole('switch')
    if (await toggle.isChecked()) await clickWhenReady(toggle)
    await flowExpect(toggle, '性别题应仅写入答卷').not.toBeChecked()
  }
  if (sample.onsite) sample.tiers = await addPaymentTiers(page, sample.locale)
  let imageId
  const uploadId = await uploadHeaderImageAndApplyTheme(page, headerImage, logger, {
    onCompleted: file => {
      imageId = requireId(file?.id, '活动头图上传文件 ID')
    },
  })
  const designer = page.locator('form-designer')
  const draftBeforeSave = await designer.evaluate(element => element.getSubmitPayload())
  const itemsPending = waitForResponse(page, 'PUT', `/be/form/${formId}/items`)
  const configPending = waitForResponse(page, 'PUT', `/be/form/${formId}/config`)
  await clickWhenReady(page.getByRole('button', { name: /^(保存草稿|儲存草稿|保存|儲存|Save draft|Save)$/i }))
  const itemsResponse = await itemsPending
  await readSuccess(itemsResponse, '保存报名表题目')
  const configResponse = await configPending
  await readSuccess(configResponse, '保存报名表主题')
  const success = { 'zh-CN': '保存成功', 'zh-HK': '儲存成功', 'en-US': 'Saved successfully' }
  await expect(page.getByText(success[sample.locale]).last(), `活动后台语言 ${sample.locale} 设计器保存提示`).toBeVisible()
  const items = itemsResponse.request().postDataJSON()
  const config = configResponse.request().postDataJSON()
  const revisionNo = Number(items.revision_no)
  requireValue(Number.isSafeInteger(revisionNo) && revisionNo > 0, true, '活动草稿应有正整数版本号')
  requireValue(Number(config.revision_no), revisionNo, '活动题目和主题必须保存到同一版本')
  checkValue(items.title, sample.title, '活动设计器保存标题', blockers)
  checkValue(items.subtitle, sample.subtitle, '活动设计器保存说明', blockers)
  assertSavedPayloads({
    itemsPayload: items, configPayload: config, title: sample.title, subtitle: sample.subtitle,
    today, endDate, radioOptionUploadIds, headerUploadId: uploadId, expectedSequence: sample.fields, groupTypes: sample.groupTypes,
  })
  const choices = createChoiceEnhancementContract(items.items)
  await assertStoredDesignerContent(page, { description: items.description, theme_config: config.theme_config }, richContent, '活动保存请求')
  const itemKeys = checkItems(items.items, '活动设计器保存', sample, { blockers })
  if (sample.onsite) {
    const products = items.items.find(item => item.type_code === 'payment').option.products
    sample.tiers = sample.tiers.map((tier, i) => ({ ...tier, value: products[i].value }))
  }
  const theme = config.theme_config
  checkValue(theme?.header_image?.image?.upload_id, uploadId, '活动保存应使用本次上传的头图', blockers)
  const colors = themeColors(theme)
  for (const [name, value] of Object.entries(colors)) {
    expect(value, `活动设计器${name}应为推荐配色`).toMatch(/^#[0-9a-f]{6}$/i)
  }
  if (await designer.evaluate(element => element.getHasUnsavedChanges())) {
    const current = await designer.evaluate(element => element.getSubmitPayload())
    const saved = await read('', true)
    const savedItems = saved.items ?? saved.form.items
    // 多人报名时，宿主在发送请求前将题组邮箱同步为必填。只接受这一项经过独立回读的转换。
    const email = draftBeforeSave.itemsPayload.items.find(item => item.group_code && item.type_code === 'email')
    if (email?.rule_config?.required?.enabled === 2) {
      for (const [stage, fields] of [['请求', items.items], ['草稿', savedItems], ['设计器', current.itemsPayload.items]]) {
        const field = fields.find(item => item.item_key === email.item_key && item.group_code === email.group_code)
        requireValue(field?.rule_config?.required?.enabled, 1, `多人报名${stage}必须将同一题组邮箱设为必填`)
      }
      email.rule_config.required.enabled = 1
    }
    assertOnlySavedImageReferencesChanged(draftBeforeSave, current, saved.form.theme_config.header_image.image,
      uploadId, savedItems)
  }
  return { revisionNo, itemKeys, imageId, colors, richContent, choices }
}

function themeColors(theme) {
  return {
    提交按钮颜色: theme?.submit_button?.background_color?.toLowerCase(),
    表单底色: theme?.form_container?.background_color?.toLowerCase(),
    页面底色: theme?.wallpaper?.background_color?.color?.toLowerCase(),
  }
}

function checkTheme(theme, design, label) {
  const image = theme?.header_image?.image
  // 文件异步转码可变更路径，使用上传完成时的正式 ID 识别同一张图片。
  expect(String(image?.id ?? ''), `${label}头图应为本次上传文件`).toBe(design.imageId)
  expect(image?.path, `${label}头图应有正式路径`).toMatch(/\S/)
  const colors = themeColors(theme)
  for (const [name, value] of Object.entries(design.colors)) {
    expect(colors[name], `${label}${name}应与设计器一致`).toBe(value)
  }
}

function checkItems(items, label, sample, { expectedKeys, blockers, publicPage = false } = {}) {
  if (!Array.isArray(items)) {
    checkValue(false, true, `${label}必须提供报名题目`, blockers)
    return []
  }
  const check = (actual, expected, field) => checkValue(actual, expected, `${label} ${field}`, blockers)
  const payment = items.find(item => item.type_code === 'payment')
  if (sample.onsite) checkTiers(payment, sample.tiers, check)
  else check(Boolean(payment), false, '免费活动不能包含付款档位')
  const visible = items.filter(item => !isSystemItem(item) && Number(item.hidden) !== 1)
  // 接口数组顺序可能不同，按实际展示顺序核对分页与题型。
  visible.sort((a, b) => Number(a.sort) - Number(b.sort))
  check(visible.filter(item => item.type_code === 'page').length, 3, '应有三页')
  check(visible.map(item => item.type_code), sample.fields, '报名题型与分页顺序')
  const questions = visible.filter(item => item.type_code !== 'page')
  const keys = questions.map(item => item.item_key)
  check(new Set(keys).size, keys.length, '题目标识应唯一')
  const layout = ['field_group', 'description', 'divider']
  const required = questions.filter(item => !item.group_code && !layout.includes(item.type_code))
  check(required.length, REQUIRED_FIELD_TYPES.length + 1 + Number(sample.onsite), '根级必答题数量')
  for (const [index, item] of questions.entries()) {
    const field = `第 ${index + 1} 项 ${item.type_code}`
    check(typeof item.item_key === 'string' && Boolean(item.item_key.trim()), true, `${field} 标识有效`)
    if (expectedKeys) check(item.item_key, expectedKeys[index], `${field} 标识与保存时一致`)
    if (!layout.includes(item.type_code)) check(Number(item.rule_config?.required?.enabled), 1, `${field} 应为必填`)
  }
  check(questions.find(item => item.type_code === 'input')?.label, sample.inputTitle, '单行文本业务标题')
  const gender = questions.find(item => item.type_code === 'gender')
  check(gender?.option?.choices?.map(option => option.value), ['male', 'female', 'secret'], '性别选项')
  const group = questions.find(item => item.type_code === 'field_group')
  const children = questions.filter(item => item.group_code && item.group_code === group?.item_key)
  check(children.map(item => item.type_code), sample.groupTypes, '题组内子题顺序')
  if (!publicPage) {
    check(Number(gender?.common_config?.collect_to_contact?.enabled), sample.collectGender ? 1 : 2, '性别题联系人收录配置')
    for (const item of [questions[0], ...children.filter(child => CONTACT_PRESET_TYPES.includes(child.type_code))]) {
      check(Number(item?.common_config?.collect_to_contact?.enabled), 1, `${item?.item_key} 收录联系人配置`)
    }
  }
  return keys
}

function checkForm(detail, sample, design, label, blockers) {
  const { form } = detail
  const check = (actual, expected, field) => checkValue(actual, expected, `${label} ${field}`, blockers)
  check(form.title, sample.title, '活动标题')
  check(Number(form.is_activity), 1, '应为活动报名表')
  check(form.subtitle, sample.subtitle, '活动报名说明')
  check(form.source_language, design.sourceLanguage, '活动原文语言')
  const items = detail.items ?? form.items
  checkItems(items, label, sample, { expectedKeys: design.itemKeys, blockers })
  if (sample.onsite) {
    checkPaymentMethod(form, sample.paymentMode, check)
    checkPaymentStocks(form, sample.tiers, check)
  }
  const config = form.submit_config
  check(Number(config?.submission_quota?.enabled), 1, '报名名额限制应开启')
  check(Number(config?.submission_quota?.quota), sample.quota, '报名名额同步')
  const frequency = config?.frequency?.not_allow_multiple_submissions
  check(Number(frequency?.enabled), 1, '禁止重复报名')
  check(frequency?.condition, ['mobile'], '按手机号判重')
  check(config?.enrollment_type?.selected, sample.enrollmentType, '题组收录与报名方式应一致')
  const period = config?.time_range_close_rule
  check(Number(period?.enabled), 1, '报名时间限制')
  check(period?.start_time, sample.signupStart, '表单报名开始时间')
  check(period?.end_time, sample.signupEnd, '表单报名结束时间')
  expect(period?.not_open_message, `${label}未开放提示`).toMatch(/\S/)
  expect(period?.already_closed_message, `${label}已截止提示`).toMatch(/\S/)
  const collection = form.submitted_config?.contact_collect_mode
  check(Number(collection?.enabled), 1, '联系人收录应开启')
  check(collection?.selected, 'ignore', '联系人冲突应忽略')
  assertChoiceEnhancementPersistence(items, design.choices, label)
  checkTheme(form.theme_config, design, label)
  return items
}

async function editParticipation(page, formId) {
  const edit = page.getByRole('button', { name: /编辑发布设定|編輯發佈設定|Edit publishing settings/i })
  await clickWhenReady(edit)
  const label = page.locator('label').filter({ has: page.getByText(/^(不限制|No restrictions)$/i) })
  const radio = label.getByRole('radio')
  await clickWhenReady(radio)
  await expect(radio, '公开报名页参与条件应为不限制').toBeChecked()
  const section = label.locator('xpath=ancestor::section[1]')
  const [response] = await Promise.all([
    waitForResponse(page, 'PUT', `/be/form/${formId}/config`),
    clickWhenReady(section.getByRole('button', { name: /^(确定|确认|確定|確認|Confirm|OK)$/i })),
  ])
  requireValue(Number(response.request().postDataJSON().share_config.portal_publish.participation.login_required), 2,
    '公开报名页保存请求应允许访客报名')
  requireValue(Number((await response.json()).code), 0, '公开报名页参与条件保存成功')
  await flowExpect(edit, '参与条件保存完毕').toBeVisible()
}

async function configurePublicEnrollment(page, formId, read, apiBaseUrl, authorization) {
  const draft = await read('', true)
  const { form } = draft
  const portal = form.share_config?.portal_publish
  if (Number(portal?.enabled) !== 1 || Number(portal.participation?.login_required) !== 1) return
  requireValue(form.status, 'draft', '访客报名仅在新活动草稿设置')
  requireValue(String(form.id), formId, '访客报名设置应属于新活动')
  if (form.team.features.some(item => item.feature_code === 'client_account' && Number(item.enabled) === 1)) {
    await editParticipation(page, formId)
  } else {
    // 未开通服务中心的机构隐藏参与条件，但活动草稿仍可能默认要求登录。
    const payload = {
      revision_no: form.draft_revision_no,
      expected_edit_token: draft.edit_token ?? form.edit_token,
      share_config: { portal_publish: { enabled: 1, participation: { login_required: 2 } } },
    }
    const result = await page.evaluate(async ({ url, authorization, payload }) => {
      const response = await fetch(url, {
        method: 'PUT', mode: 'same-origin', redirect: 'error',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      return { ok: response.ok, body: await response.json() }
    }, { url: `${apiBaseUrl.replace(/\/$/, '')}/be/form/${formId}/config`, authorization, payload })
    requireValue(result.ok && String(result.body.code) === '0', true, '后台保存访客报名参与条件成功')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await flowExpect(page.locator('.share-link-channel-card').first(), '刷新后应显示分享渠道').toBeVisible()
  }
  const saved = (await read('', true)).form.share_config.portal_publish
  requireValue(Number(saved.participation.login_required), 2, '公开报名页参与条件应持久化')
}

async function configureOutreach({ page, formId, sample, read, logger, ...options }) {
  await ensureIgnoreStrategyInSettings(page, logger)
  const collection = page.getByRole('switch', { name: /是否收录联系人开关|是否收錄聯絡人開關|Collect contacts switch/i })
  await expect(collection, '活动开启联系人收录后应锁定开关').toBeDisabled()
  if (sample.onsite) sample.paymentMode = await configureOnsitePayment(page, formId, logger, read)
  const settings = await configurePostCollectionSettings({
    ...options, page, formId, title: sample.title, logger, inspectBusinessResponse,
    uploadImage: uploadImageThroughBrowser,
    readForm: async () => (await read('', true)).form,
  }, {
    activity: {
      channelName: sample.channelName,
      notification: {
        subject: `${sample.subject}｜${sample.title}`,
        body: `<p>${sample.message(sample.date, sample.fullAddress)}</p>`,
      },
    },
  })
  flowExpect(settings.channel?.link, '发布前必须取得本次活动分享链接').toMatch(/^https?:\/\//)
  return settings
}

async function checkDraft(read, formId, activityId, sample, design, settings, blockers) {
  const detail = await read('', true)
  requireValue(String(detail.form.id), formId, '活动草稿必须属于本次创建的报名表')
  assertActivityPublication(detail.form.audit)
  requireValue(Number(detail.form.draft_revision_no), design.revisionNo, '待发布草稿版本应与设计器保存版本一致')
  requireValue(detail.form.status, 'draft', '首次发布前应处于草稿状态')
  checkForm(detail, sample, design, '活动发布前草稿', blockers)
  assertStoredSettings(detail.form, settings)
  const draft = await read('activity', true)
  requireValue(String(draft.activity.id), activityId, '草稿必须对应新建活动')
  requireValue(String(draft.activity.form_id), formId, '活动草稿必须对应当前报名表')
  checkSchedule(draft, sample, '活动草稿', blockers)
  checkValue(draft.summary?.slot_count, sample.slots.length, '活动草稿时段数', blockers)
  checkValue(draft.summary?.session_count, sample.sessionCount, '活动草稿场次数', blockers)
  const activityCode = draft.activity.activity_code
  requireValue(typeof activityCode === 'string' && Boolean(activityCode.trim()), true, '活动编号不能为空')
  expect(activityCode, '活动自动编号应为 P 后接至少九位数字').toMatch(/^P\d{9,}$/)
  // 首次保存会同步主表编号，正式时段和节次要等发布后才生成。
  const live = await read('activity')
  requireValue(String(live.activity.id), activityId, '正式排期检查必须读取同一活动')
  checkValue(live.slots, [], '发布前正式排期必须为空', blockers)
  checkValue(live.summary?.slot_count, 0, '发布前正式时段数应为零', blockers)
  checkValue(live.summary?.session_count, 0, '发布前正式场次数应为零', blockers)
  flowExpect(blockers, '活动关键配置异常，停止发布').toEqual([])
  return activityCode
}

export async function publishActivity(page, formId, revisionNo, logger, locale) {
  const publishButton = page.getByRole('button', { name: /^(发布|發[佈布]|Publish)$/i })
  const approval = page.getByRole('button', { name: PUBLISH_APPROVAL_BUTTON })
  if (!await publishButton.isVisible() && await approval.isVisible()) {
    await expect(approval, '活动发布审批按钮文案符合后台语言').toHaveText(activityAuditCopy[locale].submit)
    throw new Error('当前机构要求发布审批，活动脚本需要可直接发布的账号和机构')
  }
  const { body } = await publishFormFromDesigner(page, { formId, logger, label: '发布活动' })
  requireValue(String(body.data.form_id), formId, '发布结果必须属于当前报名表')
  requireValue(body.data.status, 'published', '发布结果必须为已发布')
  requireValue(Number(body.data.revision_no), revisionNo, '发布版本必须与草稿一致')
  await page.waitForURL(url => url.pathname === '/form-activity/list')
  return body
}

async function findPublishedActivity(page, formId, sample, activityCode, revisionNo) {
  const { title } = sample
  const titleInput = page.getByPlaceholder(/请输入标题|請輸入標題|Please enter title|Enter a title or note/i)
  await flowExpect(titleInput, '发布后应回到活动列表').toBeVisible({ timeout: scaleTimeout(45_000) })
  await dismissFormOnboarding(page)
  const tabs = page.locator('.form-activity-audit-tabs')
  if (await tabs.isVisible()) await clickWhenReady(tabs.getByText(/^(已发布|已發[佈布]|Published)$/i))
  await titleInput.fill(title)
  const [response] = await Promise.all([
    waitForResponse(page, 'GET', '/be/form/list', { matches: url => url.searchParams.get('filter[title]') === title }),
    clickWhenReady(page.getByRole('button', { name: /^(查询|查詢|搜索|搜尋|Search)$/i })),
  ])
  const body = await readSuccess(response, '按标题查询活动')
  const record = getFormListRecords(body, '已发布活动').find(item => String(item.id) === formId)
  expect(record?.title, '活动列表标题应匹配').toBe(title)
  expect(record?.status, '活动列表状态应为已发布').toBe('published')
  expect(record?.is_activity, '活动列表应标记为活动').toBe(1)
  assertActivityPublication(record)
  expect(record?.activity_code, '活动列表编号应与草稿一致').toBe(activityCode)
  expect(record?.session_count, '活动列表场次总数').toBe(sample.sessionCount)
  expect(Number(record?.current_revision_no), '列表应展示本次发布版本').toBe(revisionNo)
  await expect(page.locator('.form-activity-list__title-link', { hasText: title }), '列表应显示完整活动标题').toHaveText(title)
  return record
}

async function checkPublishedSchedule(read, formId, activityId, activityCode, sample) {
  const live = await read('activity')
  checkSchedule(live, sample, '正式活动')
  requireValue(String(live.activity.id), activityId, '正式活动 ID 必须与草稿一致')
  requireValue(String(live.activity.form_id), formId, '正式活动应关联当前报名表')
  requireValue(live.activity.activity_code, activityCode, '正式活动编号应与草稿一致')
  expect(live.activity.title, '正式活动标题应与设计器一致').toBe(sample.title)
  requireValue(live.activity.status, 'published', '正式活动状态应为已发布')
  expect(live.summary?.slot_count, '正式排期时段数').toBe(sample.slots.length)
  expect(live.summary?.session_count, '正式排期场次数').toBe(sample.sessionCount)
  const { summary, slots } = await read('activity/session')
  expect(summary?.session_count, '场次列表汇总').toBe(sample.sessionCount)
  expect(summary?.participant_times, '场次列表报名人次应为零').toBe(0)
  expect(summary?.attended_times, '场次列表签到人次应为零').toBe(0)
  requireValue(slots?.length, sample.slots.length, '场次列表时段总数')
  const schedule = sample.slots.map((plan, index) => {
    const slot = live.slots.find(item => Number(item.slot_no) === index + 1)
    const slotId = requireId(slot?.id, `正式时段 ${index + 1} ID`)
    const group = slots.find(item => String(item.slot_id) === slotId)
    requireValue(String(group?.slot_id), slotId, '场次应归属正式发布的时段')
    requireValue(group.sessions?.length, plan.dates.length, `时段 ${index + 1} 场次数`)
    expect(group.locations?.map(place => place.address), `时段 ${index + 1} 场次列表地点`).toEqual(plan.addresses)
    const sessions = plan.dates.map(date => {
      const session = group.sessions.find(item => item.session_date === date)
      const label = `时段 ${index + 1} 场次 ${date}`
      requireValue(session?.session_date, date, `${label} 日期`)
      expect(session.location?.address, `${label} 首个地点`).toBe(plan.addresses[0])
      for (const [level, key] of REGION_KEYS.entries()) {
        expect(session.location?.[key], `${label} 地区 ${key}`).toBe(sample.region[level].id)
      }
      checkTimes(session.session_start_time, session.session_end_time, plan, label)
      expect(session.status, `${label} 应尚未开始`).toBe('not_started')
      expect(session.expected_count, `${label} 应到人数应为零`).toBe(0)
      expect(session.attended_count, `${label} 签到人数应为零`).toBe(0)
      expect(session.slot_remark, `${label} 备注应与配置一致`).toBe(plan.remark)
      return { sessionId: requireId(session.id, `${label} ID`), date, status: session.status, location: session.location }
    })
    return { slotId, startTime: plan.start, endTime: plan.end, remark: plan.remark, locations: slot.locations,
      dateSelectType: slot.date_select_type, rule: plan.repeat ?? { calendar_dates: plan.dates }, sessions }
  })
  requireValue(new Set(schedule.map(slot => slot.slotId)).size, schedule.length, '正式时段 ID 应唯一')
  const ids = schedule.flatMap(slot => slot.sessions.map(session => session.sessionId))
  requireValue(new Set(ids).size, sample.sessionCount, '正式场次 ID 应唯一')
  // 兼容单场次联动参数，明确选取日历时段的活动首日，避免依赖接口排序。
  return { slots: schedule, slotId: schedule[0].slotId, sessionId: schedule[0].sessions[0].sessionId }
}

export async function checkPublicSummary(page, response, activity, sample) {
  const { data } = await readSuccess(response, '公开活动摘要')
  expect(String(data.form?.form_id ?? data.form?.id), '公开活动摘要表单 ID').toBe(activity.formId)
  expect(data.activity_code, '公开活动摘要编号').toBe(activity.activityCode)
  expect(data.activity_type, '公开活动摘要类型').toBe(sample.activityType)
  expect(data.slot_count, '公开活动摘要时段数').toBe(sample.slots.length)
  expect(data.session_count, '公开活动摘要场次数').toBe(sample.sessionCount)
  const region = activity.sourceLanguage === sample.requestedLanguage
    ? sample.region : await readRegion(page, activity.sourceLanguage)
  const fullAddress = [...region.map(node => node.name), sample.address].join('/')
  expect(data.location_text, '公开活动摘要应包含完整三级地址').toBe(fullAddress)
  const formatDate = value => {
    const [year, month, day] = value.split('-')
    return activity.sourceLanguage === 'en_US' ? value : `${year}年${month}月${day}日`
  }
  const date = [...new Set([sample.date, sample.endDate])].map(formatDate).join(' - ')
  expect(data.activity_period_text, '公开活动摘要日期').toBe(date)
  for (const slot of sample.slots) {
    expect(data.session_summary_text, `公开活动摘要开始时间 ${slot.start}`).toContain(slot.start)
    expect(data.session_summary_text, `公开活动摘要结束时间 ${slot.end}`).toContain(slot.end)
  }
  const summary = page.locator('.fb-runtime-activity-summary:visible').first()
  await expect(summary, '公开报名页应显示活动地点').toContainText(fullAddress)
  await expect(summary, '公开报名页应显示活动日期').toContainText(date)
  await expect(summary, '公开报名页应显示开始时间').toContainText(START)
  await expect(summary, '公开报名页应显示结束时间').toContainText(END)
}

async function inspectPublicPage(page, activity, formContract, sample, design) {
  const { link } = activity
  const { formId, title, revisionNo, fieldKeys } = formContract
  const origin = new URL(link).origin
  const [response, summary] = await Promise.all([
    waitForResponse(page, 'GET', `/f/form/${formId}`, { origin }),
    waitForResponse(page, 'GET', `/f/activity/${formId}/summary`, { origin }),
    page.goto(link, { waitUntil: 'domcontentloaded' }),
  ])
  const { data } = await readSuccess(response, '公开报名页配置')
  requireValue(String(data.form.form_id ?? data.form.id), formId, '分享链接必须打开本次活动')
  const { form } = data
  const portal = form.share_config?.portal_publish
  requireValue(Number(portal?.enabled) === 1 && Number(portal.participation?.login_required) === 1, false, '公开报名页应允许访客报名')
  expect(form.is_activity, '公开报名页应为活动').toBe(1)
  expect(form.title, '公开报名页配置标题').toBe(title)
  expect(form.subtitle, '公开报名页配置说明').toBe(sample.subtitle)
  expect(form.status, '公开报名页配置应为已发布').toBe('published')
  expect(Number(data.revision_no), '公开页版本应与本次发布一致').toBe(revisionNo)
  expect(form.source_language, '公开报名页原文语言应与草稿一致').toBe(design.sourceLanguage)
  expect(form.resolved_language, '公开报名页应使用原文语言').toBe(design.sourceLanguage)
  expect(form.available_languages, '公开报名页仅提供本次发布的原文语言').toEqual([design.sourceLanguage])
  checkItems(data.items, '公开报名页', sample, { expectedKeys: design.itemKeys, publicPage: true })
  checkTheme(form.theme_config, design, '公开报名页')
  await checkPublicSummary(page, summary, activity, sample)
  await assertPublicDesignerContent(page, design.richContent)
  await expect(page.locator('.fb-runtime-form-title:visible').first(), '公开报名页应显示活动标题').toHaveText(title)
  await expect(page.locator('.fb-runtime-form-subtitle:visible').first(), '公开报名页应显示报名说明').toHaveText(sample.subtitle)
  const image = form.theme_config?.header_image?.image
  const header = page.locator('.form-header-img img:visible').first()
  await expect(header, '公开报名页应显示本次头图').toHaveAttribute('src', image?.url || image?.path || '')
  await expect.poll(() => header.evaluateAll(images => images.some(img => img.complete && img.naturalWidth > 0)),
    { message: '公开报名页头图应加载成功', timeout: scaleTimeout(10_000) }).toBe(true)
  for (const type of CONTACT_PRESET_TYPES) {
    await expect(page.locator(`.fb-runtime-field-card[data-item-key="${fieldKeys[type]}"]`),
      `报名页首屏应显示 ${type}`).toBeVisible()
  }
}

export async function run({
  siteBaseUrl, apiBaseUrl, environmentCode, ignoreHTTPSErrors = false, extraHTTPHeaders,
  variables = {}, headerImagePath, artifactWriter, captureFailureScreenshot = true,
  signal, logger = () => {}, recordApiResponse, recordResourceResponse,
}) {
  if (!siteBaseUrl || !apiBaseUrl) throw new Error('运行环境必须提供 Web 和 API 基址')
  const site = new URL(siteBaseUrl)
  if (!['TEST', 'HK_PROD'].includes(environmentCode) || site.hostname.endsWith('.lingxi360.com')) {
    throw new Error('活动仅适用于香港版 TEST 或 HK_PROD 环境')
  }
  if (new URL(apiBaseUrl).origin !== site.origin) throw new Error('Web 基址与 API 基址必须同源')
  const authorization = extraHTTPHeaders?.Authorization
  if (!authorization) throw new Error('后台需要环境登录后的 Token')
  const locale = resolveAdminLocale({ ADMIN_LOCALE: 'zh-HK', ...variables })
  const sample = activitySample(variables, locale)
  const blockers = []
  const customImage = headerImagePath?.trim() || variables.HEADER_IMAGE_PATH?.trim()
  const images = {
    headerImage: await ensureHeaderImage(customImage || ACTIVITY_HEADER_IMAGE_PATH),
    choiceImage: await ensureHeaderImage(customImage || DEFAULT_HEADER_IMAGE_PATH),
  }
  const contextOptions = { ignoreHTTPSErrors, viewport: { width: 1600, height: 1000 }, locale, timezoneId: 'Asia/Hong_Kong' }
  const recording = { onApiResponse: recordApiResponse, onResourceResponse: recordResourceResponse }
  let browser
  let context
  let page
  let observer
  let publicObserver
  let editTokens
  let stopAbortClose = () => false
  try {
    throwIfRunAborted(signal)
    browser = await launchGoogleChrome()
    stopAbortClose = closePlaywrightOnAbort(signal, () => ({ browser, context }), { logger })
    throwIfRunAborted(signal)
    context = await browser.newContext(contextOptions)
    observer = attachNetworkObserver(context, { ...recording, initialPhase: '创建空白活动' })
    await observer.ready
    editTokens = observeFormEditTokens(context, apiBaseUrl)
    await context.addInitScript(({ origin, token, locale }) => {
      if (location.origin !== origin) return
      localStorage.setItem('token', token)
      localStorage.setItem('arco-locale', locale)
    }, { origin: site.origin, token: authorization, locale })
    const tokenViolations = []
    context.on('request', request => {
      const url = new URL(request.url())
      if (url.origin === site.origin && url.pathname.startsWith('/api/be/') && request.headers().authorization !== authorization) {
        tokenViolations.push(`${request.method()} ${url.pathname}`)
      }
    })
    page = await context.newPage()
    observeUiReadiness(page)
    page.setDefaultTimeout(scaleTimeout(45_000))
    page.setDefaultNavigationTimeout(scaleTimeout(90_000))
    page.on('response', response => {
      const { pathname } = new URL(response.url())
      if (!/\/form-(settings|designer)\.js$/.test(pathname)) return
      if (response.headers()['content-type']?.includes('text/html')) {
        logger('error', `活动编辑组件 ${pathname} 返回了 HTML，请检查该版本的静态资源部署`)
      }
    })
    const formId = await createActivity(page, siteBaseUrl, sample)
    logger('info', '已创建空白活动，开始配置排期', { formId, title: sample.title, date: sample.date, quota: sample.quota, locale })
    const read = async (resource = '', draft = false) => {
      const body = await fetchFormDetail(page, apiBaseUrl, formId, authorization, resource, { draft })
      flowExpect(String(body.code) === '0' && Boolean(body.data), `必须读取${draft ? '草稿' : '正式'}数据 ${resource || 'form'}`).toBe(true)
      return body.data
    }
    observer.setPhase('保存活动设定')
    const activityId = await configureActivity(page, formId, sample, read, blockers)
    observer.setPhase('设计三页全题型报名表并保存草稿')
    await waitForDesignerBootstrap(page, logger)
    const initialForm = (await read('', true)).form
    requireValue(String(initialForm.id), formId, '活动创建后必须读取当前报名表')
    // 机构关闭系统多语言后，后端以机构默认语言保存原文。
    const team = initialForm.team
    requireValue(Array.isArray(team?.features), true, '活动原文语言校验需要机构功能列表')
    const multilingual = team.features.find(feature => feature.feature_code === 'multilingual')
    const sourceLanguage = Number(multilingual?.enabled) === 1 ? sample.requestedLanguage : team.default_language
    requireValue(Boolean(sourceLanguage), true, '活动原文语言必须可由机构配置确定')
    requireValue(initialForm.source_language, sourceLanguage, '活动原文语言应符合机构多语言设置')
    const registration = await designRegistrationForm(page, formId, sample, images, logger, blockers, read)
    const design = { ...registration, sourceLanguage }
    const saved = await read('', true)
    requireValue(String(saved.form.id), formId, '活动首次保存后回读的报名表 ID')
    requireValue(Number(saved.form.draft_revision_no), design.revisionNo, '活动首次保存后回读的草稿版本')
    checkItems(saved.items ?? saved.form.items, '活动首次保存回读', sample, { expectedKeys: design.itemKeys, blockers })
    checkTheme(saved.form.theme_config, design, '活动首次保存回读')
    await assertStoredDesignerContent(page, saved.form, design.richContent, '活动草稿独立回读')
    assertChoiceEnhancementPersistence(saved.items ?? saved.form.items, design.choices, '活动草稿独立回读')
    checkValue(saved.form.title, sample.title, '活动首次保存回读标题', blockers)
    checkValue(saved.form.subtitle, sample.subtitle, '活动首次保存回读说明', blockers)
    checkValue(saved.form.source_language, sourceLanguage, '活动首次保存回读原文语言', blockers)
    const { revisionNo } = design
    observer.setPhase('设置联系人收录、报名通知和分享渠道')
    const settings = await configureOutreach({
      page, formId, sample, read, logger, siteBaseUrl, artifactWriter, imagePath: images.choiceImage,
      enhancementItems: saved.items ?? saved.form.items, enhancementChoices: design.choices,
      setPhase: phase => observer.setPhase(phase),
    })
    const { channel } = settings
    observer.setPhase('设置公开报名参与条件')
    await configurePublicEnrollment(page, formId, read, apiBaseUrl, authorization)
    const link = resolveChannelFormUrl(`${publicOriginForSite(siteBaseUrl)}/form/?id=${formId}`, channel)
    observer.setPhase('核对活动草稿及正式排期隔离')
    const activityCode = await checkDraft(read, formId, activityId, sample, design, settings, blockers)
    throwIfRunAborted(signal)
    observer.setPhase('发布活动')
    const published = await publishActivity(page, formId, revisionNo, logger, locale)
    logger('info', '已发布活动，开始回读', { formId, activityId, activityCode, revisionNo })
    observer.setPhase('核对已发布列表、报名表和正式场次')
    const record = await findPublishedActivity(page, formId, sample, activityCode, revisionNo)
    const detail = await read()
    const { form } = detail
    requireValue(String(form.id), formId, '正式报名表必须与创建结果一致')
    requireValue(form.status, 'published', '活动报名表应已发布')
    const items = checkForm(detail, sample, design, '活动发布后详情')
    await assertStoredDesignerContent(page, form, design.richContent, '活动发布后回读')
    expect(Number(form.current_revision_no), '正式报名表版本应与发布响应一致').toBe(revisionNo)
    const publishedChannel = form.share_config?.channel?.find(item => item.code === channel.code)
    expect(publishedChannel?.title, '正式活动分享渠道名称').toBe(sample.channelName)
    expect(publishedChannel?.link, '正式活动分享渠道链接').toBe(link)
    expect(publishedChannel?.enabled, '正式活动分享渠道应开启').toBe(1)
    assertActivityPublication(form.audit)
    assertActivityAuditConfig(form)
    const notificationTemplates = await read('notification/template')
    assertAuditTemplates(notificationTemplates)
    settings.publishedNotifications = assertStoredSettings(form, settings, { published: true, notificationTemplates })
    const { slotId, sessionId, slots } = await checkPublishedSchedule(read, formId, activityId, activityCode, sample)
    observer.setPhase('活动发布后后台预览')
    const previewUrl = new URL('/form-activity/settings', siteBaseUrl)
    previewUrl.search = new URLSearchParams({ id: formId, type: 'activity', step: 'share' }).toString()
    await page.goto(previewUrl.href, { waitUntil: 'domcontentloaded' })
    settings.preview = await inspectSettingsPreview({ page, artifactWriter, logger, signal, phase: '活动发布后后台预览' })
    await artifactWriter.writeFile('form-settings.json', JSON.stringify(settings, null, 2), {
      encoding: 'utf8', type: 'attachment', mimeType: 'application/json',
    })
    await editTokens.assert()
    expect(tokenViolations, '所有后台请求应使用环境登录凭据').toEqual([])

    const formCode = firstFormCode(published, record, detail)
    const formContract = createFormLinkContract({ formId, formCode, title: sample.title, revisionNo, items })
    if (sample.onsite) {
      const payment = items.find(item => item.type_code === 'payment')
      formContract.fieldKeys.payment = payment.item_key
      formContract.pageFieldKeys.at(-1).push(payment.item_key)
    }
    formContract.checkPageValidation = true
    formContract.richContent = design.richContent
    formContract.settings = { ...settings, publishedNotification: settings.publishedNotifications.automationNotification,
      shareChannel: channel }
    expect(formContract.settings.channel.link, '活动联动参数分享渠道链接').toBe(link)
    expect(formContract.settings.channel.code, '活动联动参数分享渠道标识').toBe(publishedChannel?.code)
    expect(formContract.pageFieldKeys.map(keys => keys.length), '活动联动参数应保留三页全部根组件').toEqual([8, 10, sample.onsite ? 11 : 10])
    const { groupUsername, groupMobile, groupEmail } = formContract.fieldKeys
    const groupKeys = sample.enrollmentType === 'self' ? [formContract.fieldKeys.groupInput] : [groupUsername, groupMobile, groupEmail]
    expect([...formContract.pageFieldKeys.flat(), ...groupKeys].sort(), '活动联动参数应覆盖全部根组件及题组子题')
      .toEqual([...design.itemKeys].sort())
    const activityContract = {
      payment: sample.onsite ? { mode: sample.paymentMode, itemKey: formContract.fieldKeys.payment, tiers: sample.tiers } : null,
      version: 2, scenario: sample.scenario, slots, endDate: sample.endDate, formId, activityId, activityCode, slotId, sessionId, title: sample.title, revisionNo,
      adminLocale: locale, sourceLanguage,
      activityType: sample.activityType, enrollmentType: sample.enrollmentType, quota: sample.quota, duplicateCheckRules: ['mobile'],
      date: sample.date, startTime: START, endTime: END, address: sample.address, link,
      region: sample.region, fullAddress: sample.fullAddress, signupStart: sample.signupStart, signupEnd: sample.signupEnd,
      durationMode: sample.durationMode, fixedDurationHours: sample.durationMode === 'fixed' ? 2 : 0, requireSignature: sample.requireSignature,
    }
    throwIfRunAborted(signal)
    // 公开页使用独立上下文，仅查看报名入口，不产生报名记录。
    await waitForSignupStart(sample.signupStart, { signal, logger })
    const publicContext = await browser.newContext(contextOptions)
    publicObserver = attachNetworkObserver(publicContext, { ...recording, initialPhase: '通过分享渠道打开公开报名页' })
    await publicObserver.ready
    page = await publicContext.newPage()
    page.setDefaultTimeout(scaleTimeout(45_000))
    page.setDefaultNavigationTimeout(scaleTimeout(90_000))
    await inspectPublicPage(page, activityContract, formContract, sample, design)
    logger('success', '已完成活动发布及报名入口检查', { formId, activityId, slotId, sessionId })
    return {
      formId, formCode, activityId, activityCode, slotId, sessionId, title: sample.title,
      status: form.status, revisionNo, link, formContract, activityContract,
    }
  } catch (error) {
    if (!signal?.aborted && captureFailureScreenshot && page && artifactWriter?.captureScreenshot) {
      try {
        const artifact = await artifactWriter.captureScreenshot(page, `screenshots/活动创建与发布-失败-${Date.now()}.png`, { fullPage: true })
        logger('error', '活动创建与发布失败，已保存页面截图', { artifact })
      } catch (screenshotError) {
        logger('warning', '保存活动失败截图时出错', { reason: screenshotError.message })
      }
    }
    throw error
  } finally {
    editTokens?.stop()
    try {
      await Promise.all([publicObserver?.stop({ signal }), observer?.stop({ signal })])
    } finally {
      if (!await stopAbortClose()) await closePlaywrightHandles({ context, browser }, { logger })
    }
  }
}
