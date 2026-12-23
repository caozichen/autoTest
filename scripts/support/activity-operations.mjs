import { parseFormLinkContract } from './form-link-contract.mjs'
import { check, parameter, requireActivityEnvironment } from './activity-admin.mjs'
import { waitForPageResponsesBeforeNavigation } from './page-response-completion.mjs'
import { scaleTimeout } from './environment-timeouts.mjs'
import { checkPaymentMethod } from './activity-payment.mjs'
import { detailParts } from './form-copy-inheritance.mjs'
import { preserveMutationResponseBeforeNavigation, readResponseText } from './navigation-response-body.mjs'

export function validId(id, label) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || /^0+$/.test(id)) throw new Error(label + ' ID 无效')
  return id
}

export const publishedIds = activity => activity.slots.flatMap(slot => slot.sessions.map(row => row.sessionId))

function unique(ids, label) {
  if (!Array.isArray(ids)) throw new Error(label + '必须为数组')
  for (const id of ids) validId(id, label)
  check(new Set(ids).size, ids.length, label + '不能重复')
}

export function resolveOperations(options, attendance = false) {
  requireActivityEnvironment(options)
  const v = options.variables ?? {}
  const form = parseFormLinkContract(v.FORM_CONTRACT)
  const activity = parameter(v, 'ACTIVITY_CONTRACT')
  if (!form?.items?.length || !activity.slots?.length || activity.slots.some(s => !Array.isArray(s.sessions) || !s.sessions.length)) {
    throw new Error('请传入创建步骤原始表单、活动及时段场次数据')
  }
  const { formId, activityId, activityCode, slots } = activity
  check(['zh-CN', 'zh-HK', 'en-US'].includes(activity.adminLocale), true, '活动后台语言')
  check(['fixed', 'none', 'checkinout'].includes(activity.durationMode), true, '活动时长模式')
  check(typeof activity.requireSignature, 'boolean', '活动签名开关')
  check(['single', 'recurring'].includes(activity.activityType), true, '活动类型')
  if (activity.payment) {
    check(activity.activityType, 'single', '现场付款场景为单次活动')
    check(['onsite', 'cash'].includes(activity.payment.mode), true, '仅允许现场付款')
  }
  if (activity.scenario !== undefined) {
    check(activity.scenario, activity.payment ? 'single_onsite' : activity.activityType + '_free', '创建场景与活动配置一致')
  }
  if (!attendance) {
    const { channel, enhancements } = form.settings ?? {}
    check(Boolean(channel?.code && Array.isArray(enhancements?.choices) && enhancements.choices.length), true, '模板校验需要源渠道和选择题配置')
  }
  validId(formId, '表单')
  validId(activityId, '活动')
  unique(slots.map(s => s.slotId), '时段')
  unique(publishedIds(activity), '场次')
  for (const key of ['formId', 'revisionNo', 'title']) check(form[key], activity[key], '创建结果 ' + key)
  const ids = { FORM_ID: formId, ACTIVITY_ID: activityId, ACTIVITY_SLOT_ID: slots[0].slotId,
    ACTIVITY_SESSION_ID: slots[0].sessions[0].sessionId }
  for (const [key, id] of Object.entries(ids)) if (v[key]) check(v[key], id, '上游参数 ' + key)
  const management = attendance || v.ACTIVITY_MANAGEMENT_CONTRACT ? parameter(v, 'ACTIVITY_MANAGEMENT_CONTRACT') : null
  const previous = !attendance && v.ACTIVITY_ATTENDANCE_CONTRACT ? parameter(v, 'ACTIVITY_ATTENDANCE_CONTRACT') : null
  if ((attendance || v.ACTIVITY_MANAGEMENT_CONTRACT) && !management) throw new Error('报名管理结果无效')
  if (!attendance && v.ACTIVITY_ATTENDANCE_CONTRACT && !previous) throw new Error('出席结果无效')
  for (const contract of [management, previous].filter(Boolean)) {
    for (const [key, value] of Object.entries({ formId, activityId, activityCode })) check(contract[key], value, '上游业务关联 ' + key)
  }
  if (management) {
    unique(management.enrollmentIds, '有效报名')
    if (v.ACTIVITY_ENROLLMENT_IDS) check(parameter(v, 'ACTIVITY_ENROLLMENT_IDS'), management.enrollmentIds, '有效报名列表与管理结果一致')
    if (management.skipped) {
      check(management.reason, 'quota_blocked', '仅整份超额允许跳过管理')
      check(management.submissionId, null, '拦截无答卷')
      check(management.enrollmentIds, [], '拦截无报名')
    } else {
      validId(management.submissionId, '报名答卷')
      if (v.SUBMISSION_ID) check(v.SUBMISSION_ID, management.submissionId, '原始答卷关联')
      if (!management.enrollmentIds.length) check(Boolean(management.cancellation?.cancelledIds?.length), true, '空名单必须有取消依据')
      if (activity.payment) {
        check(management.payment?.status, 'paid', '现场缴费活动仅允许已付款记录')
        check(management.payment.method, 'cash', '现场现金订单')
        check(management.payment.currency, 'HKD', '现场订单币种')
        validId(management.payment.orderNo, '现场订单')
      }
    }
  }
  return { activity, form, management, previous }
}

export async function verifySource({ read, activity, management }) {
  const [detail, source, roster] = await Promise.all([read('/activity'), read(), read('/activity/enrollment?per_page=100')])
  const expected = { id: activity.activityId, form_id: activity.formId, activity_code: activity.activityCode,
    status: 'published', title: activity.title, activity_type: activity.activityType, enrollment_type: activity.enrollmentType,
    duration_mode: activity.durationMode, require_signature: activity.requireSignature ? 1 : 2 }
  for (const [key, value] of Object.entries(expected)) check(detail.activity[key], value, '源活动 ' + key)
  check(source.form.id, activity.formId, '源表单匹配')
  check(source.form.status, 'published', '源表单已发布')
  check(Number(source.form.draft_revision_no ?? 0), 0, '源表单不能有未发布的修改')
  if (activity.payment) checkPaymentMethod(source.form, activity.payment.mode, check)
  else check(detailParts(source).items.some(item => item.type_code === 'payment'), false, '免费活动无付款题')
  check(Number(source.form.current_revision_no), activity.revisionNo, '源发布版本')
  check(roster.list.length, roster.meta.total, '读取完整报名名单')
  const rows = roster.list.filter(row => row.status === 'success')
  if (management) {
    const { submissionId, submissions, payment, cancellation } = management
    check(rows.map(row => row.id).sort(), [...management.enrollmentIds].sort(), '只操作本次管理后的有效报名')
    const order = new Map(management.enrollmentIds.map((id, index) => [id, index]))
    rows.sort((a, b) => order.get(a.id) - order.get(b.id))
    const allowed = [submissionId, submissions?.submissionId, cancellation?.repeated?.submissionId].filter(Boolean)
    for (const row of rows) check(allowed.includes(row.form_submission_id), true, '有效报名关联本次答卷')
    for (const id of cancellation?.cancelledIds ?? []) {
      const original = roster.list.find(row => row.id === id)
      check(original?.form_submission_id, submissionId, '取消记录对应原答卷')
      check(original.status, 'cancelled', '已取消者不得参与签到')
    }
    if (activity.payment && !management.skipped) {
      const { order, source, amount_summary } = await read('/submission/' + submissionId + '/payment-detail')
      check(source.form_id, activity.formId, '付款表单归属')
      check(source.activity_id, activity.activityId, '付款活动归属')
      check(amount_summary.currency, payment.currency, '付款详情币种')
      check(order.order_no, payment.orderNo, '现场订单归属')
      check(order.order_status, 'paid', '现场订单仍已付款')
    }
  }
  return { detail, source, rows, roster: roster.list }
}

export async function navigateAdmin({ page, observer, siteBaseUrl, signal, logger }, path) {
  await waitForPageResponsesBeforeNavigation(page, observer, { origins: [new URL(siteBaseUrl).origin], signal, logger })
  await page.goto(new URL(path, siteBaseUrl).href, { waitUntil: 'domcontentloaded' })
}

export async function uiWrite(page, method, path, action) {
  const navigating = method === 'POST' && path.startsWith('/form/template/') && path.endsWith('/create-form')
  const stop = navigating ? await preserveMutationResponseBeforeNavigation(page, {
    origin: new URL(page.url()).origin, path: '/be' + path,
  }) : null
  try {
    const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === method
      && new URL(r.url()).pathname.endsWith('/be' + path), { timeout: scaleTimeout(45000) }), action?.()])
    check(response.ok(), true, path + ' 界面请求成功')
    const result = JSON.parse(await readResponseText(response))
    check(Number(result.code), 0, path + ' 界面操作业务成功')
    return { data: result.data, payload: response.request().postData() ? response.request().postDataJSON() : {} }
  } finally {
    await stop?.()
  }
}
