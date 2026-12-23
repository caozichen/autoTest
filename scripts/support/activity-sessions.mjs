import { randomUUID } from 'node:crypto'
import { check } from './activity-admin.mjs'
import { publishedIds, validId } from './activity-operations.mjs'

const total = (rows, field) => rows.reduce((n, row) => n + row[field], 0)
const rate = (present, expected) => expected ? Math.round(present * 10000 / expected) / 100 : 0
const active = row => !['paused', 'cancelled'].includes(row.status)

export function verifySchedule({ slots, summary }) {
  const all = slots.flatMap(slot => slot.sessions)
  check(new Set(all.map(row => row.id)).size, all.length, '场次不重复')
  for (const slot of slots) {
    const rows = slot.sessions.filter(active)
    check(slot.session_count, rows.length, '时段有效场次数')
    for (const key of ['attended_count', 'expected_count']) check(slot[key], total(rows, key), '时段汇总 ' + key)
    for (const row of rows) {
      check(row.attended_count >= 0 && row.attended_count <= row.expected_count, true, '场次实到不超过应到')
      check(Number(row.attendance_rate), rate(row.attended_count, row.expected_count), '场次出席率')
    }
  }
  const valid = all.filter(active)
  check(summary.session_count, valid.length, '活动有效场次数')
  check(summary.participant_times, total(valid, 'expected_count'), '活动应到人次')
  check(summary.attended_times, total(valid, 'attended_count'), '活动实到人次')
  check(Number(summary.avg_attendance_rate), rate(summary.attended_times, summary.participant_times), '活动平均出席率')
  return all
}

export async function readSchedule({ activity, read, rows }) {
  const schedule = await read('/activity/session')
  const all = verifySchedule(schedule)
  for (const slot of activity.slots) {
    const group = schedule.slots.find(s => s.slot_id === slot.slotId)
    for (const planned of slot.sessions) {
      const row = group?.sessions.find(s => s.id === planned.sessionId)
      check(row?.session_date, planned.date, '发布场次日期及归属')
      check(row.location?.address, planned.location?.address, '发布场次地址')
      check(row.session_start_time.slice(0, 5), slot.startTime.slice(0, 5), '场次开始时间')
      check(row.session_end_time.slice(0, 5), slot.endTime.slice(0, 5), '场次结束时间')
      check(row.status, 'not_started', '仅操作本轮未开始的活动')
      check(row.expected_count, rows.length, '原场次应到与有效报名一致')
    }
  }
  return all
}

async function remark({ activity, request }, sid) {
  const path = '/form/' + activity.formId + '/activity/session/' + sid + '/remark'
  const text = '场次备注-' + randomUUID()
  const { id } = await request(path, { remark: text })
  validId(id, '新增备注')
  const find = async () => (await request(path)).list.find(r => r.id === id)
  check((await find())?.remark, text, '新增场次备注回读')
  try {
    await request(path + '/' + id, { remark: text + '-修改' }, 0, 'PUT')
    check((await find())?.remark, text + '-修改', '场次备注修改回读')
  } finally {
    await request(path + '/' + id, undefined, 0, 'DELETE')
  }
  check(Boolean(await find()), false, '删除本次新增备注')
}

export async function exerciseSessions(ctx) {
  const { activity, request, read, rows, observer } = ctx
  observer.setPhase('场次排期、备注及单场取消')
  const path = '/form/' + activity.formId + '/activity/session'
  const ids = publishedIds(activity)
  const marker = '自动化改期-' + activity.activityId
  const scratchMarker = '自动化临时-' + activity.activityId
  const workMarker = '自动化排期-' + activity.activityId
  const eid = rows[0].id
  const { title, place_type, province_id, city_id, district_id, address } = activity.slots[0].locations[0]
  const start = location_remark => ({ activity_slot_id: activity.slots[0].slotId, session_date: activity.date,
    session_start_time: '19:00', session_end_time: '19:30',
    locations: [{ sort: 1, title, place_type, province_id, city_id, district_id, address, location_remark }] })
  const extraSessions = async () => (await readSchedule(ctx)).filter(s => !ids.includes(s.id))
  const verifyExtra = (row, tag, moved = false) => {
    validId(row?.id, '本轮新增场次')
    check(row.location?.location_remark, tag, '不操作未知场次')
    check(row.location.address, address, '本轮新增场次地点')
    check(row.session_date, activity.date, '本轮新增场次日期')
    check(row.session_start_time.slice(0, 5), moved ? '20:00' : '19:00', '本轮新增场次开始时间')
    check(row.session_end_time.slice(0, 5), moved ? '20:30' : '19:30', '本轮新增场次结束时间')
    check(row.attended_count, 0, '不操作已有出席的额外场次')
  }
  const create = async tag => {
    const result = await request(path, start(tag))
    const sid = validId(result.session_id, '新增场次')
    const extras = await extraSessions()
    check(extras.map(s => s.id), [sid], '新增场次与源场次隔离')
    const [row] = extras
    verifyExtra(row, tag)
    check(row.status, 'not_started', '新增场次未开始')
    check(row.expected_count, rows.length, '新场次自动绑定所有有效报名')
    check(row.can_delete, true, '独立未签到场次允许删除')
    return row
  }
  const binding = async id => {
    const { participants, session } = await read('/activity/session/' + id)
    check(session.expected_count, rows.length - 1, '单场取消仅减少一位应到')
    const record = participants.find(p => p.activity_enrollment_id === eid)
    check(record?.participant_status, 'cancelled', '场次保留取消记录')
    check(record.can_signin, false, '单场取消后禁止签到')
    check(record.participation_cancel_reason, marker, '单场取消原因')
  }
  const finishMove = async (extras, sid, next) => {
    check(extras.length, 2, '仅存在一组改期记录')
    const old = extras.find(s => s.id === sid)
    const current = extras.find(s => s.id === next)
    verifyExtra(old, workMarker)
    verifyExtra(current, workMarker, true)
    check(old.status, 'cancelled', '改期原场次转为取消')
    check(old.rescheduled_to_session_id, next, '源场次指向后继')
    check(current.rescheduled_from_session_id, sid, '后继保留来源')
    check(current.reschedule_remark, marker, '改期原因')
    check(current.can_delete, false, '改期历史禁止删除')
    if (current.status !== 'cancelled') {
      check(current.status, 'not_started', '仅取消未开始的改期后继')
      await binding(next)
      await request(path + '/' + next + '/cancel', {})
      const after = await readSchedule(ctx)
      check(after.find(row => row.id === next)?.status, 'cancelled', '取消改期后继')
      check(after.filter(active).map(s => s.id).sort(), [...ids].sort(), '场次变更结束仅保留原有效排期')
    }
    return [sid, next]
  }

  // 请求已生效但响应丢失时，按场地备注、时间和改期关系定位，不按列表顺序猜测。
  const extras = await extraSessions()
  if (extras.length > 1) {
    const moved = extras.find(s => s.reschedule_remark === marker)
    return finishMove(extras, moved?.rescheduled_from_session_id, moved?.id)
  }
  let [work] = extras
  if (!work) {
    await remark(ctx, ids[0])
    work = await create(scratchMarker)
  }
  if (work.location?.location_remark === scratchMarker) {
    verifyExtra(work, scratchMarker)
    check(work.status === 'not_started' && work.can_delete && work.expected_count === rows.length, true, '仅删除未变更的临时场次')
    await request(path, start(scratchMarker), 30002)
    await request(path + '/' + work.id, undefined, 0, 'DELETE')
    check((await extraSessions()).length, 0, '重叠被拒绝，删除临时场次后原排期完整')
    work = await create(workMarker)
  }
  verifyExtra(work, workMarker)
  check(['not_started', 'paused'].includes(work.status), true, '排期场次未开始或已暂停')
  const sid = work.id
  const base = path + '/' + sid
  if (work.status === 'not_started' && work.expected_count === rows.length) {
    const cancelPath = base + '/enrollment/' + eid + '/cancel'
    const first = await request(cancelPath, { cancel_reason: marker })
    check(first.activity_enrollment_id, eid, '取消指定报名者')
    check(first.activity_session_id, sid, '仅取消指定场次')
    check(first.participant_status, 'cancelled', '单场参与状态已取消')
    const repeat = await request(cancelPath, { cancel_reason: '重复取消' })
    check(repeat.cancel_reason, marker, '重复取消保留首次原因')
    check(repeat.cancelled_at, first.cancelled_at, '重复取消保留首次时间')
    await request(base + '/attendance', { activity_enrollment_id: eid, action: 'signin', operation_id: randomUUID() }, 40001)
  }
  await binding(sid)
  if (work.status !== 'paused') await request(base + '/pause', {})
  const paused = (await readSchedule(ctx)).find(row => row.id === sid)
  check(paused?.status, 'paused', '场次暂停')
  check(paused.can_signin, false, '暂停期间禁止签到')
  check(paused.can_reschedule, true, '暂停场次允许改期')
  const move = await request(base + '/reschedule', { session_date: activity.date, session_start_time: '20:00',
    session_end_time: '20:30', reschedule_remark: marker })
  check(move.original_session.session_id, sid, '改期源场次')
  const next = validId(move.new_session.session_id, '改期新场次')
  check([...ids, sid].includes(next), false, '改期生成独立场次')
  return finishMove(await extraSessions(), sid, next)
}
