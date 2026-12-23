import { randomUUID } from 'node:crypto'
import { check, runActivityAdmin } from './support/activity-admin.mjs'
import { publishedIds, resolveOperations, verifySource } from './support/activity-operations.mjs'
import { exerciseSessions, readSchedule } from './support/activity-sessions.mjs'
import { attendancePage, manualSignin, scanSignin, selfSignin, requireSigninContact } from './support/activity-checkin-ui.mjs'

const time = value => Date.parse(value.replace(' ', 'T') + (/(Z|[+-]\d\d:\d\d)$/.test(value) ? '' : '+08:00'))

export function recognizedMinutes(activity, session, row) {
  if (!row.is_signed || activity.durationMode === 'none') return null
  if (activity.durationMode === 'fixed') return activity.fixedDurationHours * 60
  if (activity.durationMode !== 'checkinout') throw new Error('无法识别参与时长模式')
  if (!row.signout_time) return null
  const start = time(session.session_date + ' ' + session.session_start_time)
  const end = time(session.session_date + ' ' + session.session_end_time)
  const from = time(row.signin_time)
  const to = time(row.signout_time)
  if (!(start < end && from <= to)) throw new Error('无效的场次或签到签退时间')
  return Math.floor(Math.max(0, Math.min(to, end) - Math.max(from, start)) / 60000)
}

export function selectParticipants(rows) {
  const groupSize = row => rows.filter(other => other.form_submission_id === row.form_submission_id).length
  const unique = rows.find(row => groupSize(row) === 1)
  return { person: unique ?? rows[0], ambiguous: rows.find(row => groupSize(row) > 1), unique: Boolean(unique) }
}

async function snapshot({ activity, read, sid, person, rows }, state, method, manual = null) {
  const [{ session, participants }, detail] = await Promise.all([
    read('/activity/session/' + sid), read('/activity/enrollment/' + person.id),
  ])
  check(session.id, sid, '签到场次详情')
  const people = participants.filter(p => p.participant_status === 'normal')
  check(people.map(p => p.activity_enrollment_id).sort(), rows.map(r => r.id).sort(), '场次参与者等于有效报名者')
  const row = people.find(p => p.activity_enrollment_id === person.id)
  check(row.name, person.name, '场次姓名匹配')
  check(row.attendance_state, state, '出席状态 ' + state)
  check(row.duration_mode, activity.durationMode, '参与时长模式')
  const signed = !['not_signed', 'cancelled'].includes(state)
  check(row.is_signed, signed, '有效签到标识')
  check(row.can_signin, !signed, '签到权限随状态变化')
  check(row.can_signout, state === 'unsigned', '仅计时未签退者可签退')
  check(session.attended_count, Number(signed), '场次实到人数')
  check(people.filter(p => p.is_signed).length, Number(signed), '其他参与者未被代签')
  const minutes = recognizedMinutes(activity, session, row)
  check(row.system_minutes, minutes, '系统计算时长')
  check(row.manual_minutes, manual, '人工时长')
  check(row.recognized_minutes, manual ?? minutes, '人工时长优先')
  check(row.duration_source, manual !== null ? 'manual' : minutes !== null ? 'system' : null, '认定来源')
  check(session.total_recognized_minutes, row.recognized_minutes ?? 0, '场次累计分钟')
  check(detail.enrollment.id, person.id, '报名记录关联')
  check(detail.enrollment.signin_count, Number(signed), '报名者有效签到次数')
  check(detail.system_info.submission_id, person.form_submission_id, '报名答卷关联')
  check(detail.total_recognized_minutes, session.total_recognized_minutes, '个人累计分钟不含取消场次')
  const entry = detail.attendance_rows.find(r => r.activity_session_id === sid)
  for (const key of ['attendance_state', 'signin_time', 'signout_time', 'recognized_minutes', 'duration_source']) {
    check(entry?.[key], row[key], '报名详情与场次一致 ' + key)
  }
  if (signed) {
    check(row.attendance_status, 'present', '报名者已出席')
    check(row.signin_type, method, '签到来源')
    check(Boolean(row.signin_time), true, '真实签到时间')
    check(session.can_delete || session.can_reschedule, false, '签到后禁止删除和改期')
    const records = detail.signin_list.filter(r => r.activity_session_id === sid)
    check(records.length, 1, '同一报名者同一场次仅有一条有效签到')
    check(records[0].signin_type, method, '报名详情签到方式')
    check(records[0].signature_has_feedback, activity.requireSignature, '报名详情签名标识')
    check(Boolean(records[0].signature_preview_url), activity.requireSignature, '手写签名可预览')
    check(records[0].display_status, state === 'unsigned' ? 'warning' : 'completed', '签退提醒')
  }
  const sharedEmail = people.some(p => p !== row && p.email?.toLowerCase() === row.email?.toLowerCase())
  return { row, session, sharedEmail }
}

export async function exerciseAttendance(ctx, ui = { attendancePage, manualSignin, scanSignin, selfSignin }) {
  const { activity, sid, person, path, request, ambiguous, unique, observer } = ctx
  const timed = activity.durationMode === 'checkinout'
  const initial = timed ? 'unsigned' : 'signed_in'
  const base = { activity_enrollment_id: person.id }
  const reason = '自动化出席核对-' + activity.activityId
  let method = 'admin_manual'
  let current = await snapshot(ctx, 'not_signed')
  const url = await ui.attendancePage(ctx, current.session)
  const advance = async (action, state, params = {}) => {
    check(current.row.available_actions.includes(action), true, '允许操作 ' + action)
    const before = current.row.attendance_history.length
    const result = await request(path, { ...base, action, reason, operation_id: randomUUID(), ...params })
    check(result.attendance_state, state, action + ' 响应状态')
    current = await snapshot(ctx, state, method, params.manual_minutes)
    const history = current.row.attendance_history
    check(history.length, before + 1, action + ' 只新增一条历史')
    check(history[0]?.action, action, '最新出席历史动作')
    check(history[0]?.reason, reason, '出席操作原因')
    if (action === 'cancel_signin') check(current.row.cancel_reason, reason, '撤销签到原因')
  }
  observer.setPhase('手动签到与幂等校验')
  if (activity.requireSignature) {
    await request(path, { ...base, action: 'signin', operation_id: randomUUID() }, 30001)
    await snapshot(ctx, 'not_signed')
  }
  const { payload, data } = await ui.manualSignin(ctx)
  const replay = await request(path, payload)
  check(replay.activity_signin_id, data.activity_signin_id, '重放操作返回同一签到记录')
  await request(path, { ...payload, operation_id: randomUUID() }, 40004)
  current = await snapshot(ctx, initial, method)
  check(current.row.attendance_history.length, 1, '重放和重复签到均不增加历史')
  check(current.row.attendance_history[0].reason, '自动化手动签到', '手动签到备注')
  observer.setPhase('签退、补签与时长认定')
  if (timed) {
    await advance('signout', 'signed_out')
    const { signin_time, signout_time } = current.row
    await advance('correct_signout', 'signed_out', { signout_time: signin_time })
    check(current.row.signout_time, signin_time, '修正签退时间')
    await advance('revoke_signout', 'unsigned')
    check(current.row.signout_time, null, '撤销签退后清空时间')
    await advance('supplement_signout', 'signed_out', { signout_time })
    check(current.row.signout_time, signout_time, '补签退时间')
  } else await request(path, { ...base, action: 'signout', operation_id: randomUUID() }, 40004)
  if (activity.durationMode !== 'none') {
    const state = current.row.attendance_state
    await advance('adjust_duration', state, { manual_minutes: 37 })
    await advance('restore_duration', state)
  } else await request(path, { ...base, action: 'adjust_duration', manual_minutes: 37, reason }, 40004)
  await advance('cancel_signin', 'cancelled')
  if (ambiguous) {
    const blocked = await request('/form/activity/signin', { form_id: activity.formId, activity_session_id: sid,
      form_submission_id: ambiguous.form_submission_id }, 30002)
    check(blocked?.ambiguous, true, '多人答卷不能默认代签第一人')
  }
  if (unique) {
    method = 'admin_scan'
    await ui.scanSignin(ctx)
    current = await snapshot(ctx, initial, method)
    await advance('cancel_signin', 'cancelled')
  }
  method = 'self_scan'
  await ui.selfSignin(ctx, url, current.row, current.sharedEmail)
  current = await snapshot(ctx, timed ? 'signed_out' : initial, method)
  check(current.row.attendance_history[0].action, timed ? 'signout' : 'signin', '自助操作同步管理端历史')
  return current
}

async function manage(ctx) {
  const { activity, management, logger, read } = ctx
  const { formId, activityId, activityCode } = activity
  const output = values => ({ attendanceContract: { formId, activityId, activityCode, ...values } })
  const { rows, source } = await verifySource(ctx)
  const sid = publishedIds(activity)[0]
  Object.assign(ctx, { rows, sid, ...selectParticipants(rows), path: '/form/' + formId + '/activity/session/' + sid + '/attendance' })
  const before = await readSchedule(ctx)
  if (!rows.length) {
    const reason = management.skipped ? 'quota_blocked' : 'all_cancelled'
    check(before.every(s => !s.attended_count), true, '无有效报名时无人签到')
    logger('info', '无有效报名，跳过场次写入与签到', { reason })
    return output({ skipped: true, reason, attended: 0 })
  }
  check(before.find(s => s.id === sid)?.can_signin, true, '原场次在允许签到窗口内')
  check(before.filter(s => s.id !== sid).every(s => !s.attended_count), true, '其他场次无签到记录')
  const existing = (await read('/activity/session/' + sid)).participants.find(p => p.activity_enrollment_id === ctx.person.id)
  const rerun = existing?.is_signed
  check(before.find(s => s.id === sid).attended_count, Number(Boolean(rerun)), '场次无其他人签到后才可操作')
  if (rerun) {
    check(existing.signin_type, 'self_scan', '不覆盖已有签到')
    check(existing.attendance_history.some(h => h.action === 'cancel_signin' && h.reason === '自动化出席核对-' + activityId), true, '确认本脚本历史')
  } else {
    check(existing?.attendance_state, 'not_signed', '只操作全新报名场次')
    requireSigninContact(existing)
  }
  const historyIds = await exerciseSessions(ctx)
  const { row, session } = rerun
    ? await snapshot(ctx, activity.durationMode === 'checkinout' ? 'signed_out' : 'signed_in', 'self_scan')
    : await exerciseAttendance(ctx)
  const after = await readSchedule(ctx)
  check(after.filter(s => s.attended_count).map(s => s.id), [sid], '签到未波及其他场次')
  check(after.find(s => s.id === sid).attended_count, 1, '最终实到人数')
  check((await read()).form.submission_count, source.form.submission_count, '出席操作不改变提交名额')
  await attendancePage(ctx, session)
  return output({ sessionId: sid, enrollmentId: ctx.person.id, attended: 1, state: row.attendance_state,
    minutes: row.recognized_minutes, adminScan: ctx.unique ? 'signed' : 'ambiguous', historyIds, rerun })
}

export function run(options) {
  return runActivityAdmin(options, resolveOperations(options, true), '活动场次与出席管理', manage)
}
