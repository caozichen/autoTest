import { expect } from './recorded-expect.mjs'
import { readPublicChoiceStock } from './submission-management-enhancements.mjs'
import { cancelEnrollmentFromList } from './activity-enrollment-lists.mjs'
import { repeatPublicEnrollment } from '../activity-public-enroll.ui.spec.mjs'

async function readCounts({ read, browser, options, activity, siteBaseUrl }) {
  const [form, people, schedule, stock, submissions] = await Promise.all([
    read(), read('/activity/enrollment?per_page=100'), read('/activity/session'),
    readPublicChoiceStock(browser, { siteBaseUrl, formId: activity.formId,
      ignoreHTTPSErrors: options.ignoreHTTPSErrors, recordApiResponse: options.recordApiResponse }),
    read('/submission?per_page=100'),
  ])
  const adminIds = new Set(submissions.list.filter(entry => entry.source === 'admin').map(entry => entry.id))
  const adminCount = people.list.filter(row => adminIds.has(row.form_submission_id)).length
  return { used: Number(form.form.submission_count), adminCount, rows: people.list, schedule, stock }
}

function checkRelease({ answer, check }, before, after, target, last) {
  const valid = before.rows.filter(row => row.status === 'success' && row.id !== target.id)
  check(after.rows.map(row => [row.id, row.status]).sort(),
    before.rows.map(row => [row.id, row.id === target.id ? 'cancelled' : row.status]).sort(), '取消操作只影响选中的报名者')
  const sessions = after.schedule.slots.flatMap(slot => slot.sessions)
  check(after.schedule.summary.participant_times, valid.length * sessions.length, '取消后所有未开始场次的总参与人次')
  for (const session of sessions) {
    expect(session.expected_count, `取消后场次 ${session.id} 应到人数`).toBe(valid.length)
    expect(session.attended_count, `取消后场次 ${session.id} 签到人数`).toBe(0)
  }
  // 取消发生在报名者层，原提报仍占用提交名额。公共选择题由最后一位报名者释放。
  check(after.used, before.used, '保留原答卷时表单提交计数不回退')
  const expected = structuredClone(before.stock)
  for (const [key, stock] of Object.entries(expected)) {
    const selected = answer.items.find(item => item.item_key === key)?.value?.[0]?.answer?.value
    for (const value of selected ?? []) {
      if (last && Number.isFinite(stock[value])) stock[value]++
    }
  }
  check(after.stock, expected, last ? '全部取消后仅恢复选中的公共选项库存' : '部分取消时公共选项仍被同一答卷占用')
}

async function cancelOne(context, before, target, last) {
  const { request, activity, check } = context
  const reason = await cancelEnrollmentFromList(context, target)
  const after = await readCounts(context)
  const cancelled = after.rows.find(row => row.id === target.id)
  check(cancelled?.status, 'cancelled', '报名记录已取消')
  check(cancelled.cancel_reason, reason, '取消原因保存成功')
  expect(cancelled.cancelled_at, '取消时间').toBeTruthy()
  expect(cancelled.cancel_operator_id, '取消操作人').toBeTruthy()
  checkRelease(context, before, after, target, last)
  const replay = await request(`/form/${activity.formId}/activity/enrollment/${target.id}/cancel`, { cancel_reason: `${reason}-重试` })
  check(replay.activity_enrollment_id, target.id, '重复取消对应原报名记录')
  check(replay.cancel_reason, reason, '重复取消保留首次原因')
  check(replay.cancelled_at, cancelled.cancelled_at, '重复取消保留首次时间')
  check(replay.cancelled_session_count, 0, '重复取消未再次解除场次')
  const repeated = await readCounts(context)
  check(repeated.stock, after.stock, '重复取消不得重复释放库存')
  check(repeated.used, after.used, '重复取消不得改变提交计数')
  check(repeated.schedule.summary, after.schedule.summary, '重复取消不改变场次统计')
  return after
}

export async function verifyCancellation(context) {
  const { activity, enrollment, rows, browser, options, read, logger, check } = context
  let state = await readCounts(context)
  // 周期样本保留一人供后续签到。单次样本覆盖从部分取消到全部取消。
  const ordered = enrollment.enrollmentIds.map(id => rows.find(row => row.id === id))
  const targets = activity.activityType === 'recurring' && rows.length > 1
    ? [ordered.find(row => row.status === 'cancelled') ?? ordered.at(-1)] : ordered.reverse()
  for (const target of targets) {
    const current = state.rows.find(row => row.id === target.id)
    if (current?.status === 'cancelled') {
      check(current.cancel_reason, `自动化取消报名-${target.id}`, '重试时核对已完成的取消操作')
      continue
    }
    check(current?.status, 'success', '仅取消本次有效的报名者')
    const active = state.rows.filter(row => row.form_submission_id === enrollment.submissionId && row.status === 'success')
    state = await cancelOne(context, state, current, active.length === 1)
  }
  const cancelledIds = targets.map(row => row.id)
  const remaining = activity.quota - (state.used - state.adminCount)
  const username = `重报${enrollment.submissionId}`
  const existing = state.rows.filter(row => row.name === username)
  if (existing.length) {
    check(existing.length, 1, '每份原答卷仅生成一次重新报名')
    const submissionId = existing[0].form_submission_id
    const detail = await read(`/submission/${submissionId}`)
    check(detail.submission.source, 'client', '重报答卷来自公开填写页')
    check(detail.submission.form_id, activity.formId, '重报答卷属于本次活动')
    const primary = detail.items.find(item => item.item_key === context.form.fieldKeys.username)
    check(primary?.value?.[0]?.answer?.name_zh, username, '重报答卷与原公开答卷匹配')
    const people = state.rows.filter(row => row.form_submission_id === submissionId)
    check(people.length, rows.length, '重新报名的人数匹配原答卷')
    check(people.every(row => row.status === 'success'), true, '重报样本的报名记录均有效')
    logger('info', '已核对先前成功的重新报名，复用该答卷', { submissionId })
    return { cancelledIds, repeated: { submissionId, enrollmentIds: people.map(row => row.id), reused: true,
      remainingBefore: remaining, remainingAfter: remaining } }
  }
  const expected = remaining < rows.length ? 'quota' : 'success'
  logger('info', '已核对报名取消及库存，重新通过公开页验证可用名额', { cancelledIds, remaining, expected })
  const repeated = await repeatPublicEnrollment(options, { browser, read, expected, username })
  check(repeated.remainingBefore, remaining, '公开再报名与后台可用名额一致')
  check(repeated.remainingAfter, expected === 'quota' ? remaining : remaining - rows.length, '再次报名后名额')
  return { cancelledIds, repeated }
}
