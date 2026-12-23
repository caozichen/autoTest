import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { resolveScriptEntryUrl, validateScriptConfig } from './script-config-repository.mjs'
import { runtimeValue, valueAtPath } from './pipeline-values.mjs'
import { exerciseAttendance, recognizedMinutes, selectParticipants } from '../../scripts/activity-attendance-manage.ui.spec.mjs'
import { archiveApplied, republish, restoreAndClose } from '../../scripts/activity-template-lifecycle.ui.spec.mjs'
import { verifyInheritedSchedule } from '../../scripts/support/activity-inheritance.mjs'
import { resolveOperations, verifySource, uiWrite } from '../../scripts/support/activity-operations.mjs'
import { verifySchedule, exerciseSessions } from '../../scripts/support/activity-sessions.mjs'
import { signinContact } from '../../scripts/support/activity-checkin-ui.mjs'
import { inferAssertionModule } from '../../scripts/support/recorded-expect.mjs'

const identity = { formId: 'F', activityId: 'A', activityCode: 'P123' }
const session = { id: 'S', session_date: '2027-01-02', session_start_time: '09:00', session_end_time: '11:00',
  expected_count: 2, attended_count: 0, attendance_rate: '0.00', status: 'not_started', location: { address: '会场' } }
const slot = { slotId: 'T', startTime: '09:00', endTime: '11:00', remark: 'A', locations: [session.location],
  dateSelectType: 'calendar', rule: { calendar_dates: [session.session_date] },
  sessions: [{ sessionId: 'S', date: session.session_date, location: session.location }] }
const form = { formId: 'F', title: '活动', revisionNo: 1, items: [{ item_key: 'name' }],
  settings: { channel: { code: 'test' }, enhancements: { choices: [{ itemKey: 'choice' }] } } }
const activity = { ...form, ...identity, slots: [slot], activityType: 'single', enrollmentType: 'multiple',
  date: session.session_date, adminLocale: 'zh-CN', durationMode: 'fixed', requireSignature: true, fixedDurationHours: 2 }
const rows = ['E1', 'E2'].map(id => ({ id, status: 'success', form_submission_id: 'R' }))
const management = { ...identity, submissionId: 'R', enrollmentIds: ['E1','E2'] }
const fixture = () => structuredClone({ environmentCode: 'TEST', siteBaseUrl: 'https://example.test', apiBaseUrl: 'https://example.test/api',
  extraHTTPHeaders: { Authorization: 'fixture' }, variables: { FORM_CONTRACT: form, ACTIVITY_CONTRACT: activity,
    ACTIVITY_MANAGEMENT_CONTRACT: management, ACTIVITY_ENROLLMENT_IDS: JSON.stringify(management.enrollmentIds) } })
const observer = { setPhase() {} }
const config = async id => validateScriptConfig(JSON.parse(await readFile(new URL('../../config/scripts/' + id + '.json', import.meta.url))))
const extract = (cfg, data) => Object.fromEntries(cfg.responseVariableBindings.map(binding =>
  [binding.variableName, runtimeValue(valueAtPath(data, binding.responsePath))]))

test('平台三个创建入口串接管理、出席与生命周期，输出不覆盖原活动', async () => {
  const fourth = await config('activity-attendance-manage')
  const fifth = await config('activity-template-lifecycle')
  for (const c of [fourth, fifth]) assert.equal(typeof (await import(await resolveScriptEntryUrl(c))).run, 'function')
  for (const [i, name] of ['single','recurring','onsite'].entries()) {
    const ctx = fixture()
    const a = { ...activity, adminLocale: ['zh-CN','zh-HK','en-US'][i],
      activityType: i === 1 ? 'recurring' : 'single', payment: i === 2 ? { mode: 'onsite' } : null }
    const managed = { ...management, payment: i === 2 ? { status: 'paid', method: 'cash', orderNo: 'C1', currency: 'HKD' } : null }
    ctx.variables = { ...extract(await config('activity-' + name + '-publish'), { ...identity, formContract: form,
      activityContract: a, slotId: 'T', sessionId: 'S' }),
      ...extract(await config('activity-enrollment-manage'), { ...managed, managementContract: managed }) }
    assert.equal(resolveOperations(ctx, true).activity.adminLocale, a.adminLocale)
    Object.assign(ctx.variables, extract(fourth, { attendanceContract: { ...identity, sessionId: 'S', attended: 1 } }))
    assert.equal(resolveOperations(ctx).previous.attended, 1)
    assert.deepEqual(Object.keys(extract(fifth, { lifecycleContract: identity })), ['ACTIVITY_LIFECYCLE_CONTRACT'])
  }
})

test('拒绝跨活动、跨环境、脱敏参数、重复 ID、未收款和无依据空名单', () => {
  for (const mutate of [
    o => { o.environmentCode = 'CN_PROD' },
    o => { o.variables.ACTIVITY_MANAGEMENT_CONTRACT.activityId = 'B' },
    o => { o.variables.ACTIVITY_CONTRACT.slots[0].sessions = '***' },
    o => { o.variables.ACTIVITY_CONTRACT.slots[0].sessions.push({ sessionId: 'S' }) },
    o => { o.variables.ACTIVITY_CONTRACT.payment = { mode: 'offline' } },
    o => { o.variables.ACTIVITY_CONTRACT.payment = { mode: 'online' } },
    o => { o.variables.ACTIVITY_CONTRACT.scenario = 'single_onsite' },
    o => { o.variables.ACTIVITY_CONTRACT.adminLocale = 'fr-FR' },
    o => { o.variables.ACTIVITY_CONTRACT.requireSignature = 'false' },
    o => { o.variables.ACTIVITY_CONTRACT.durationMode = 'other' },
    o => { o.variables.ACTIVITY_MANAGEMENT_CONTRACT = 'null' },
    o => { delete o.variables.FORM_CONTRACT.settings },
    o => { o.variables.ACTIVITY_MANAGEMENT_CONTRACT.enrollmentIds = ['E1','E1'] },
    o => { o.variables.ACTIVITY_MANAGEMENT_CONTRACT.enrollmentIds = []; o.variables.ACTIVITY_ENROLLMENT_IDS = '[]' },
    o => { o.variables.ACTIVITY_SESSION_ID = '../S' },
    o => { o.variables.ACTIVITY_ATTENDANCE_CONTRACT = { ...identity, formId: 'wrong' } },
  ]) {
    const options = fixture()
    mutate(options)
    assert.throws(() => resolveOperations(options))
  }
})

test('模板套用跳转后读取原始响应，页面无需二次创建且释放拦截', async () => {
  const page = new EventEmitter()
  const session = new EventEmitter()
  const path = '/form/template/T/create-form'
  const url = 'https://example.test/api/be' + path
  const request = { url: () => url, method: () => 'POST', postData: () => null }
  let clicks = 0
  let detached = false
  session.detach = async () => { detached = true }
  session.send = async method => {
    if (method === 'Fetch.getResponseBody') return { body: JSON.stringify({ code: 0, data: { id: 'C' } }) }
    if (method === 'Fetch.continueResponse') page.emit('response', {
      url: () => url, ok: () => true, request: () => request, text: () => assert.fail('原页面已跳转'),
    })
  }
  page.url = () => 'https://example.test/form-activity/index'
  page.context = () => ({ newCDPSession: async () => session })
  page.waitForResponse = predicate => new Promise(resolve => page.once('response', response => {
    assert.equal(predicate(response), true)
    resolve(response)
  }))
  const result = await uiWrite(page, 'POST', path, () => {
    clicks++
    page.emit('request', request)
    session.emit('Fetch.requestPaused', { requestId: 'R', request: { method: 'POST', url } })
  })
  assert.equal(result.data.id, 'C')
  assert.equal(clicks, 1)
  assert.equal(detached, true)
  assert.equal(page.listenerCount('request'), 0)
})

test('仅允许已确认的港币现场现金订单，回读表单归属及线上渠道', async () => {
  const options = fixture()
  const a = options.variables.ACTIVITY_CONTRACT
  const m = options.variables.ACTIVITY_MANAGEMENT_CONTRACT
  a.payment = { mode: 'cash' }
  m.payment = { status: 'pending', method: 'cash', orderNo: 'C1', currency: 'HKD' }
  assert.throws(() => resolveOperations(options, true), /已付款/)
  m.payment.status = 'paid'
  const ctx = resolveOperations(options, true)
  const method = { enabled: 1, payment_mode: { selected: [{ mode: 'cash' }] }, payment_channel: { selected: [] } }
  const payment = { source: { form_id: 'F', activity_id: 'A' }, order: { order_no: 'C1', order_status: 'paid' },
    amount_summary: { currency: 'HKD' } }
  const read = async path => {
    if (!path) return { form: { id: 'F', status: 'published', current_revision_no: 1, payment_config: { payment_method: method } } }
    if (path === '/activity') return { activity: { id: 'A', form_id: 'F', activity_code: 'P123', title: form.title,
      status: 'published', activity_type: 'single', enrollment_type: 'multiple', duration_mode: 'fixed', require_signature: 1 } }
    if (path === '/submission/R/payment-detail') return payment
    return { list: [...rows].reverse(), meta: { total: 2 } }
  }
  const run = () => verifySource({ ...ctx, read })
  assert.deepEqual((await run()).rows, rows)
  payment.source.form_id = 'wrong'
  await assert.rejects(run, /付款表单归属/)
  payment.source.form_id = 'F'
  payment.amount_summary.currency = 'USD'
  await assert.rejects(run, /付款详情币种/)
  method.payment_channel.selected.push({ children: ['merchant'] })
  await assert.rejects(run, /线上商户渠道/)
})

test('整份拦截、全取消与单独套用模板不依赖虚构报名', () => {
  const ctx = fixture()
  ctx.variables.ACTIVITY_ENROLLMENT_IDS = '[]'
  ctx.variables.ACTIVITY_MANAGEMENT_CONTRACT = { ...identity, skipped: true, reason: 'quota_blocked', submissionId: null, enrollmentIds: [] }
  assert.equal(resolveOperations(ctx, true).management.skipped, true)
  ctx.variables.ACTIVITY_MANAGEMENT_CONTRACT = { ...management, cancellation: { cancelledIds: ['E1'] }, enrollmentIds: [] }
  assert.equal(resolveOperations(ctx, true).management.enrollmentIds.length, 0)
  delete ctx.variables.ACTIVITY_MANAGEMENT_CONTRACT
  assert.throws(() => resolveOperations(ctx, true))
  assert.equal(resolveOperations(ctx).management, null)
})

test('后台名单必须匹配管理答卷，不能在同一活动误操作其他报名者', async () => {
  const people = structuredClone(rows)
  const live = { id: 'F', current_revision_no: 1, status: 'published', draft_revision_no: 0 }
  const read = async path => path === '/activity' ? { activity: { id: 'A', form_id: 'F', status: 'published',
    title: form.title, activity_code: 'P123', activity_type: 'single', enrollment_type: 'multiple', duration_mode: 'fixed',
    require_signature: 1 } } : path ? { list: people, meta: { total: people.length } } : { form: live }
  const run = () => verifySource({ read, activity, management })
  assert.equal((await run()).rows.length, 2)
  live.draft_revision_no = 2
  await assert.rejects(run, /未发布的修改/)
  live.draft_revision_no = 0
  people[0].form_submission_id = 'other'
  await assert.rejects(run, /关联本次答卷/)
  people[0].id = 'other'
  await assert.rejects(run, /有效报名/)
})

test('多人与单人答卷分流，固定邮箱按区号和手机号补充定位', () => {
  assert.equal(selectParticipants(rows).unique, false)
  const one = { id: 'E3', form_submission_id: 'other' }
  const result = selectParticipants([...rows, one])
  assert.equal(result.person, one)
  assert.equal(result.ambiguous, rows[0])
  for (const mobile of ['+852-91234567','+86-13900000000']) {
    const contact = signinContact({ mobile, email: 'A@example.com' })
    assert.equal(contact.area + '-' + contact.number, mobile)
    assert.equal(contact.email, 'a@example.com')
  }
  assert.throws(() => signinContact({ mobile: '+852-****1234' }))
})

test('固定、关闭、未签退、未来、跨边界、秒级向下取整和无效时序', () => {
  const row = { is_signed: true, signin_time: '2027-01-02 08:30:00', signout_time: '2027-01-02 09:47:59' }
  const timed = values => recognizedMinutes({ durationMode: 'checkinout' }, session, { ...row, ...values })
  assert.equal(recognizedMinutes(activity, session, row), 120)
  assert.equal(recognizedMinutes({ durationMode: 'none' }, session, row), null)
  assert.equal(timed({ is_signed: false }), null)
  assert.equal(timed({ signout_time: null }), null)
  assert.equal(timed({ signout_time: '2027-01-02 08:58:00' }), 0)
  assert.equal(timed({}), 47)
  assert.equal(timed({ signout_time: '2027-01-02T04:00:00Z' }), 120)
  assert.throws(() => timed({ signout_time: '2027-01-02 08:10:00' }))
})

test('模板保留周期排除日期、场地，普通复制必须清空排期', () => {
  const repeated = { ...slot, dateSelectType: 'repeat', rule: { repeat_unit: 'week', excluded_dates: ['2027-01-09'] } }
  const plan = { ...activity, slots: [repeated] }
  const target = { summary: { session_count: 1 }, slots: [{ id: 0, slot_no: 1, start_time: '09:00:00',
    end_time: '11:00:00', slot_remark: 'A', locations: [session.location], date_select_type: 'repeat', repeated_rule: repeated.rule }] }
  verifyInheritedSchedule(plan, target)
  assert.throws(() => verifyInheritedSchedule(plan, target, true))
  verifyInheritedSchedule(plan, { slots: [], summary: { session_count: 0 } }, true)
  target.slots[0].repeated_rule = { ...repeated.rule, excluded_dates: [] }
  assert.throws(() => verifyInheritedSchedule(plan, target), /excluded_dates/)
})

test('场次增删、取消、暂停、改期、备注全流程模拟及重跑只读', async () => {
  const sessions = new Map([['S', session]])
  let serial = 0
  let mutations = 0
  let note
  let cancelled
  let stopAt
  const interrupt = stage => { if (stopAt === stage) throw new Error('模拟中断-' + stage) }
  const read = async path => {
    if (path !== '/activity/session') return { session: sessions.get(path.split('/').at(-1)), participants: [
      { activity_enrollment_id: 'E1', can_signin: false, participant_status: 'cancelled', participation_cancel_reason: cancelled.cancel_reason }] }
    const slots = [...sessions.values()].map(s => {
      const live = s.status === 'not_started'
      return { slot_id: s.id === 'S' ? 'T' : s.id, sessions: [s], session_count: Number(live),
        expected_count: live ? s.expected_count : 0, attended_count: 0 }
    })
    return { slots, summary: { attended_times: 0, avg_attendance_rate: '0.00',
      session_count: slots.filter(s => s.session_count).length, participant_times: slots.reduce((n,s) => n+s.expected_count,0) } }
  }
  const request = async (path, data, code, method) => {
    if (data || method === 'DELETE') mutations++
    const [, id, action] = path.split('/activity/session')[1].split('/')
    if (action === 'remark') {
      if (method === 'DELETE') { note = null; return }
      if (data) return note = { ...data, id: 'N' }
      return { list: note ? [note] : [] }
    }
    if (!id) {
      if (code === 30002) return
      const sid = 'N' + ++serial
      sessions.set(sid, { ...session, ...data, location: data.locations[0], can_delete: true, id: sid })
      interrupt(serial === 1 ? 'scratch' : 'work')
      return { session_id: sid }
    }
    const row = sessions.get(id)
    if (method === 'DELETE') return sessions.delete(id)
    if (action === 'enrollment') {
      row.expected_count = 1
      return cancelled ??= { activity_enrollment_id: 'E1', activity_session_id: id,
        participant_status: 'cancelled', cancelled_at: 'now', ...data }
    }
    if (action === 'attendance') return assert.equal(code, 40001)
    if (action === 'pause') {
      Object.assign(row, { status: 'paused', can_reschedule: true, can_signin: false })
      return interrupt('pause')
    }
    if (action === 'reschedule') {
      Object.assign(row, { status: 'cancelled', rescheduled_to_session_id: 'M' })
      sessions.set('M', { ...row, ...data, id: 'M', status: 'not_started', rescheduled_from_session_id: id, can_delete: false })
      interrupt('move')
      return { original_session: { session_id: id }, new_session: { session_id: 'M' } }
    }
    if (action === 'cancel') return row.status = 'cancelled'
    assert.fail(path)
  }
  const run = () => exerciseSessions({ activity, rows, read, request, observer })
  sessions.set('foreign', { ...session, id: 'foreign' })
  await assert.rejects(run, /不操作未知场次/)
  assert.equal(mutations, 0)
  sessions.delete('foreign')
  for (stopAt of ['scratch','work','pause','move']) await assert.rejects(run, new RegExp('模拟中断-' + stopAt))
  stopAt = null
  assert.deepEqual(await run(), ['N2','M'])
  assert.equal(serial, 2)
  const count = mutations
  assert.deepEqual(await run(), ['N2','M'])
  assert.equal(mutations, count)
  const bad = await read('/activity/session')
  bad.summary.participant_times++
  assert.throws(() => verifySchedule(bad), /应到人次/)
})

test('模拟两个编辑者冲突和再发布，鉴权异常与历史被覆盖不得通过', async () => {
  const scenario = async (code, overwrite) => {
    const draft = { title: '套用', status: 'published', current_revision_no: 1, draft_revision_no: 0, submission_count: 0, edit_token: 'a',
      theme_config: { header_image: { hidden: 2 } } }
    let current = structuredClone(draft)
    const send = async () => ({ status: () => 200, json: async () => ({ code, message: 'form.edit_conflict' }) })
    const request = async (path, data) => {
      if (path.endsWith('/revisions/1')) return { snapshot: { activity: { slots: [slot] }, items: overwrite && current.current_revision_no === 2 ? [] : [1] } }
      if (path.endsWith('/revisions')) return { current_revision_no: 2, revisions: [{ revision_no: 2 }, { revision_no: 1 }] }
      if (path.endsWith('/config')) return Object.assign(draft, { theme_config: data.theme_config, edit_token: 'b' })
      if (path.endsWith('/publish')) {
        assert.equal(data.expected_edit_token, 'b')
        current = { ...draft, current_revision_no: 2 }
        return { form_id: 'C', revision_no: 2 }
      }
      return { form: structuredClone(path.endsWith('?draft=1') ? draft : current) }
    }
    return republish({ observer, request, send }, { child: 'C', title: '套用', revision: 1 })
  }
  assert.equal(await scenario(30001, false), 2)
  await assert.rejects(scenario(401, false), /编辑冲突/)
  await assert.rejects(scenario(30001, true), /原发布版本/)
})

test('异常清理只能归档同一版本且无报名、无外部草稿的套用副本', async () => {
  const applied = { child: 'C', childActivityId: 'B', title: '套用', revision: 2 }
  const live = { id: 'C', title: '套用', status: 'published', submission_count: 0, current_revision_no: 2, draft_revision_no: 0 }
  let writes = 0
  const run = async (changes = {}, expected = applied) => {
    const form = { ...live, ...changes }
    const request = async path => {
      if (path === '/form/C/activity') return { activity: { id: 'B', form_id: 'C' } }
      if (path === '/form/C/archive') {
        writes++
        form.status = 'archived'
        return { status: form.status }
      }
      return { form }
    }
    return archiveApplied({ activity, applied: expected, request })
  }
  await assert.rejects(run({}, { ...applied, child: activity.formId }), /源活动不能归档/)
  await assert.rejects(run({}, { ...applied, childActivityId: 'other' }), /副本活动身份/)
  for (const changes of [{ submission_count: 1 }, { title: '被修改' }, { current_revision_no: 3 }, { draft_revision_no: 3 }]) {
    await assert.rejects(run(changes), /仅归档/)
  }
  assert.equal(writes, 0)
  await run()
  assert.equal(writes, 1)
})

test('新脚本断言按业务分组', () => {
  assert.equal(inferAssertionModule('activity-attendance-manage', '认定时长'), '签退与参与时长')
  assert.equal(inferAssertionModule('activity-template-lifecycle', '冲突请求'), '活动版本与并发编辑')
})
for (const mode of ['fixed','none','checkinout']) test('模拟手动签到、撤销、扫码及个人出席回读 ' + mode, async () => {
  const timed = mode === 'checkinout'
  const signature = mode !== 'none'
  const roster = structuredClone(rows)
  if (timed) roster[1].form_submission_id = 'another'
  const path = '/form/F/activity/session/S/attendance'
  const history = []
  let state = 'not_signed'
  let method = ''
  let manual = null
  let out = null
  const signin = (type, reason) => {
    method = type
    state = timed ? 'unsigned' : 'signed_in'
    history.unshift({ action: 'signin', reason })
    out = null
  }
  const request = async (url, data, code = 0) => {
    if (url === '/form/activity/signin') {
      assert.equal(code, 30002)
      return { ambiguous: true }
    }
    assert.equal(url, path)
    const { action, reason } = data
    if (action === 'signin') {
      if (data.operation_id === 'first') return { activity_signin_id: 'I' }
      return assert.equal(code, signature && !data.upload_id ? 30001 : 40004)
    }
    if ((action === 'signout' && !timed) || (action === 'adjust_duration' && !signature)) return assert.equal(code, 40004)
    assert.equal(code, 0)
    if (action === 'adjust_duration') manual = data.manual_minutes
    if (action === 'restore_duration') manual = null
    if (action === 'cancel_signin') { state = 'cancelled'; out = null }
    if (action.endsWith('signout')) {
      out = action === 'revoke_signout' ? null : data.signout_time ?? '2027-01-02 09:30:00'
      state = out ? 'signed_out' : 'unsigned'
    }
    history.unshift({ action, reason })
    return { attendance_state: state }
  }
  const read = async url => {
    const signed = !['not_signed','cancelled'].includes(state)
    const system = !signed ? null : mode === 'fixed' ? 120 : out ? (out.endsWith('09:30:00') ? 30 : 0) : null
    const entry = { activity_enrollment_id: 'E1', participant_status: 'normal',
      attendance_state: state, attendance_status: signed ? 'present' : 'to_signin', duration_mode: mode,
      is_signed: signed, can_signin: !signed, can_signout: state === 'unsigned', signin_type: method,
      system_minutes: system, manual_minutes: manual, recognized_minutes: manual ?? system,
      duration_source: manual !== null ? 'manual' : system !== null ? 'system' : null,
      signin_time: '2027-01-02 09:00:00', signout_time: out, attendance_history: [...history],
      cancel_reason: history[0]?.reason, email: 'test@example.com',
      available_actions: ['adjust_duration','restore_duration','signout','correct_signout','revoke_signout','supplement_signout','cancel_signin'] }
    const total = manual ?? system ?? 0
    if (url === '/activity/session/S') return { session: { ...session, attended_count: Number(signed),
      total_recognized_minutes: total, can_delete: false, can_reschedule: false }, participants: [entry,
      { activity_enrollment_id: 'E2', participant_status: 'normal', email: entry.email }] }
    assert.equal(url, '/activity/enrollment/E1')
    return { enrollment: { id: 'E1', signin_count: Number(signed) }, system_info: { submission_id: 'R' },
      total_recognized_minutes: total, attendance_rows: [{ ...entry, activity_session_id: 'S' }], signin_list: [{
        activity_session_id: 'S', signin_type: method, signature_has_feedback: signature,
        signature_preview_url: signature ? 'signature' : null, display_status: state === 'unsigned' ? 'warning' : 'completed' }] }
  }
  const ui = {
    attendancePage: async () => 'qr',
    manualSignin: async () => {
      signin('admin_manual','自动化手动签到')
      return { payload: { action: 'signin', operation_id: 'first', upload_id: signature ? 'sig' : null },
        data: { activity_signin_id: 'I' } }
    },
    scanSignin: async () => signin('admin_scan'),
    selfSignin: async (_, url, row, shared) => {
      assert.equal(url, 'qr')
      assert.equal(shared, true)
      signin('self_scan')
      if (timed) await request(path, { action: 'signout' })
    },
  }
  const ctx = { activity: { ...activity, durationMode: mode, requireSignature: signature }, observer,
    sid: 'S', path, request, read, rows: roster, ...selectParticipants(roster) }
  const result = await exerciseAttendance(ctx, ui)
  assert.equal(result.row.recognized_minutes, timed ? 30 : signature ? 120 : null)
  assert.equal(history.filter(h => h.action === 'cancel_signin').length, timed ? 2 : 1)
})
test('恢复历史草稿、丢弃草稿与停止再开放不改变已发布版本', async () => {
  const form = { edit_token: 'a', draft_revision_no: 0, current_revision_no: 2, submission_count: 0, is_closed: 2 }
  const snapshot = { items: [{ item_key: 'name' }], activity: { slots: [slot] }, form_schema: { theme_config: { header_image: { hidden: 2 } } } }
  const restored = structuredClone(snapshot)
  const switches = []
  const request = async (path, data, code, method) => {
    if (path.endsWith('/restore-revision')) {
      assert.equal(data.expected_edit_token, form.edit_token)
      const restore = data.revision_no === 1
      Object.assign(form, { draft_revision_no: restore ? 3 : 0, edit_token: restore ? 'b' : 'c' })
      return { status: restore ? 'draft' : 'published', restored_from_revision_no: 1, edit_token: form.edit_token }
    }
    if (path.endsWith('/revisions/1')) return { snapshot }
    if (path.endsWith('/draft-comparison')) return { draft: { revision_no: 3, snapshot: restored }, published: { revision_no: 2 } }
    if (path.endsWith('/closure')) {
      assert.equal(method, 'PUT')
      switches.push(data.is_closed)
      form.is_closed = data.is_closed
      return data
    }
    return { form: structuredClone(form) }
  }
  await restoreAndClose({ request, observer }, 'C', 2)
  assert.deepEqual(switches, [1,2])
  assert.equal(form.draft_revision_no, 0)
  form.submission_count = 1
  await assert.rejects(restoreAndClose({ request, observer }, 'C', 2), /无报名/)
  form.submission_count = 0
  restored.activity.slots = []
  await assert.rejects(restoreAndClose({ request, observer }, 'C', 2), /排期及场地/)
})
