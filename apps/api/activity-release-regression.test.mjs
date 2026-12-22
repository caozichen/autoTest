import assert from 'node:assert/strict'
import test from 'node:test'
import { activitySample } from '../../scripts/activity-single-publish.ui.spec.mjs'
import { checkStoredSubmission, resolveRegistration } from '../../scripts/activity-public-enroll.ui.spec.mjs'
import { resolveManagement } from '../../scripts/activity-enrollment-manage.ui.spec.mjs'
import { waitForSignupStart } from '../../scripts/support/activity-schedule.mjs'
import { assertActivityAuditConfig, assertActivityPublication, assertActivityFeedback } from '../../scripts/support/activity-audit.mjs'
import { inspectPublishedVisibility } from '../../scripts/support/submission-history-visibility.mjs'

const siteBaseUrl = 'https://activity.example.test'
const channel = { code: 'join', title: '活动渠道', link: siteBaseUrl + '/form/?id=F1&channel_code=join' }
const options = { environmentCode: 'TEST', siteBaseUrl, apiBaseUrl: siteBaseUrl + '/api', extraHTTPHeaders: { Authorization: 'fixture' } }

function input() {
  const keys = ['username', 'mobile', 'email', 'input']
  const form = { formId: 'F1', revisionNo: 2, title: '测试活动', settings: { channel },
    fieldKeys: Object.fromEntries(keys.map(key => [key, key])), items: keys.map(item_key => ({ item_key })) }
  const identity = { formId: 'F1', activityId: 'A1', activityCode: 'P123456789', quota: 1, enrollmentType: 'multiple' }
  const activity = { ...identity, title: form.title, revisionNo: 2, adminLocale: 'zh-HK', scenario: 'recurring_free',
    date: '2027-01-01', endDate: '2027-03-12', duplicateCheckRules: ['mobile'], link: channel.link,
    slots: [['01-01', '01-03', '01-08'], ['01-01', '01-15', '01-22', '01-29', '02-05', '02-12', '02-19', '02-26', '03-05', '03-12'],
      ['02-01', '03-01']].map((days, index) => ({ slotId: 'S' + index,
        sessions: days.map(day => ({ sessionId: index + '-' + day, date: '2027-' + day })) })) }
  const enrollment = { ...identity, status: 'quota_blocked', submissionId: null, enrollmentIds: [], participantCount: 0,
    sessionIds: activity.slots.flatMap(slot => slot.sessions.map(x => x.sessionId)), remainingBefore: 1, remainingAfter: 1,
    rejection: { reason: 'quota', code: 40004 } }
  return { ...options, variables: { FORM_CONTRACT: form, ACTIVITY_CONTRACT: activity,
    ACTIVITY_ENROLLMENT_CONTRACT: enrollment, SUBMISSION_ASSERTIONS: {} } }
}

test('周期活动报名按发布时的开始日期展开，跨天重跑不受当天日期影响，日期错位仍能识别', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T09:00:00+08:00') })
  const context = input()
  assert.equal(activitySample({ ACTIVITY_SCENARIO: 'recurring_free' }, 'zh-HK').sessionCount, 14)
  assert.equal(resolveRegistration(context).sessions.length, 15)
  context.variables.ACTIVITY_CONTRACT.slots[2].sessions[0].date = '2027-02-02'
  assert.throws(() => resolveRegistration(context), /场次日期/)
})

test('报名详情同时核对渠道名称、渠道编码及原始答案，拒绝用编码冒充名称', async () => {
  const registration = resolveRegistration(input())
  registration.form.fieldKeys.groupUsername = 'guest'
  registration.form.fieldKeys.gender = 'gender'
  const submission = { id: 'R1', form_id: 'F1', revision_no: 2, channel: { ...channel } }
  const answers = { username: { name_zh: '甲' }, guest: { name_zh: '乙' }, gender: { value: ['female'] }, channel: 'join' }
  const verify = () => checkStoredSubmission(async () => ({
    submission, items: Object.entries(answers).map(([item_key, answer]) => ({ item_key, value: [{ answer }] })),
  }), registration, 'R1', { username: '甲', groupUsername: '乙' }, undefined, {})
  await verify()
  submission.channel.title = channel.code
  await assert.rejects(verify, /渠道名称/)
  submission.channel.title = channel.title
  answers.channel = channel.title
  await assert.rejects(verify, /原始渠道答案/)
})

test('历史版本启用计分时列表和详情均应显示总分，自动编号不能由答卷值推断', async () => {
  const page = { async evaluate(_fn, { url }) {
    const revision_no = Number(url.split('/').at(-1))
    const data = revision_no
      ? { revision_no, snapshot: { form_schema: { ext_config: { has_scoring: revision_no === 1 ? 1 : 2 } } } }
      : { current_revision_no: 2, revisions: [{ revision_no: 1 }, { revision_no: 2 }] }
    return { ok: true, code: 0, data }
  } }
  const flags = { show_total_score: true, show_special_code: false }
  const verify = changes => inspectPublishedVisibility(page, { ...options, formId: 'F1', list: flags, detail: { ...flags, ...changes } })
  assert.equal((await verify({})).scoringRevision, 1)
  await assert.rejects(verify({ show_total_score: false }), /总分可见性/)
  await assert.rejects(verify({ show_special_code: true }), /自动编号可见性/)
})

test('香港报名开放时间只等待短暂窗口，支持取消并拒绝异常时间', async () => {
  await waitForSignupStart('2000-01-01 08:00:00')
  await assert.rejects(waitForSignupStart('invalid'), /无效/)
  await assert.rejects(waitForSignupStart('2099-01-01 08:00:00'), /尚未开放/)
  const controller = new AbortController()
  const start = new Date(Date.now() + 8 * 3600000 + 60000).toISOString().slice(0, 19).replace('T', ' ')
  const waiting = waitForSignupStart(start, { signal: controller.signal })
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
})

test('只在首次报名整份被拦截时跳过业务操作，保留流水线绑定，异常数据不能跳过', () => {
  const context = input()
  const { blockedResult: result } = resolveManagement({ ...context, variables: Object.fromEntries(
    Object.entries(context.variables).map(([k, v]) => [k, JSON.stringify(v)])) })
  assert.equal(result.managementContract.skipped, true)
  assert.equal(result.managementContract.reason, 'quota_blocked')
  assert.deepEqual([result.formId, result.activityId, result.enrollmentIds], ['F1', 'A1', []])
  for (const changes of [{ submissionId: 'unexpected' }, { remainingAfter: 0 }, { orderNo: 'O1' },
    { rejection: { reason: 'duplicate', code: 90005 } }, { rejection: { reason: 'quota', code: 123 } }, { status: undefined }]) {
    const fresh = input()
    Object.assign(fresh.variables.ACTIVITY_ENROLLMENT_CONTRACT, changes)
    assert.throws(() => resolveManagement(fresh))
  }
  const { ACTIVITY_CONTRACT: activity, ACTIVITY_ENROLLMENT_CONTRACT: enrollment } = context.variables
  activity.quota = 2
  Object.assign(enrollment, { quota: 2, remainingBefore: 2, remainingAfter: 0, status: 'enrolled',
    submissionId: 'R1', enrollmentIds: ['B1', 'B2'], participantCount: 2 })
  context.variables.SUBMISSION_ASSERTIONS = { title: activity.title, primaryContactName: '甲', groupContactName: '乙' }
  assert.deepEqual(resolveManagement(context).names, ['甲', '乙'])
})

test('分别校验发布审批、反馈核准及默认核准方式，旧审核文案不能通过', () => {
  const audit = { audit_status: 'processing', audit_status_text: '发布审批中',
    audit_next_action: 'wait_audit', audit_next_action_text: '等待发布审批' }
  assertActivityPublication(audit)
  assert.throws(() => assertActivityPublication({ ...audit, audit_next_action_text: '等待审核' }))
  assert.throws(() => assertActivityPublication({ ...audit, audit_status_text: '反馈核准中' }))
  assertActivityPublication({ audit_status: '', audit_status_text: '', audit_publish_status: 'pending_submit',
    audit_publish_status_text: '待提交發佈審批', audit_next_action: 'submit_audit', audit_next_action_text: '提交發佈審批' })
  const info = { audit_status: 'pending', audit_status_text: '反饋核准中', audit_type: 'admin', audit_type_text: '反饋核准（管理員）' }
  assertActivityFeedback(info)
  assert.throws(() => assertActivityFeedback({ ...info, audit_type_text: '管理者審核' }))
  const types = [{ code: 'admin', title: '反馈核准（管理员）' }, { code: 'assign', title: '反馈核准（指定人员）' }]
  const form = { abilities: [{ code: 'audit', title: '反饋核准' }], automation_config: { audit: { audit_type: { types } } } }
  assertActivityAuditConfig(form)
  assert.throws(() => assertActivityAuditConfig({ ...form, abilities: [{ code: 'audit', title: '審批' }] }))
  types[1].title = '指定人员审核'
  assert.throws(() => assertActivityAuditConfig(form))
})
