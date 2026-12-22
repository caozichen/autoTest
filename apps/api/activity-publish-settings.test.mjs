import assert from 'node:assert/strict'
import test from 'node:test'
import { createFormSettingsContent } from '../../scripts/support/form-settings-content.mjs'
import { assertStoredSettings } from '../../scripts/support/form-post-collection-settings.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

const base = { title: '報名測試', formId: '202', siteBaseUrl: 'https://test.example.org/' }
const activity = { channelName: '活動測試-202', notification: { subject: '報名確認', body: '<p>已收到報名</p>' } }

test('活动保留自己的名额、报名通知和分享渠道，普通表单仍配置两份提交上限', () => {
  const settings = createFormSettingsContent({ ...base, activity })
  assert.equal(settings.submissionQuota, undefined)
  assert.equal(settings.channelName, activity.channelName)
  assert.deepEqual(settings.automationNotification, activity.notification)
  assert.ok(settings.managerNotification.body.includes(settings.runMarker))
  assert.ok(settings.agreement.body.includes(settings.runMarker))
  assert.ok(settings.feedback.body.includes(settings.runMarker))
  assert.equal(createFormSettingsContent(base).submissionQuota.quota, 2)
})

for (const published of [false, true]) test(`活动${published ? '发布' : '草稿'}回读逐项识别设置丢失`, () => {
  const content = createFormSettingsContent({ ...base, activity })
  const rule = { scenario_code: 'submitted_success', channel: 'email' }
  const admin = { ...rule, ...content.managerNotification, recipients: { users: [{ id: 1, username: '管理者' }] } }
  const user = { ...rule, ...content.automationNotification }
  const form = {
    is_activity: 1, submit_config: { submission_quota: { enabled: 1, quota: 10 } },
    common_config: { privacy_policy: { enabled: 1, agreements: [{ content: content.agreement.body }] } },
    submitted_config: {
      category_and_tag: { enabled: 1, user_behavior: [{ action: 'submitted_success', category: [1], tag: [2] }] },
      show_submission_status_text: { enabled: 2 },
    },
    notification_config: {
      admin_notification: { enabled: 1, notifications: [admin] }, user_notification: { enabled: 1, notifications: [user] },
      customized_feedback: { enabled: 1, body: content.feedback.body },
      submission_view_qrcode: { enabled: 1, validity_days: 3 },
      promotion_link: { enabled: 1, actions: [{ type: 'href', link: content.promotion.link }] },
    },
    ext_config: {
      result_display: { enabled: 1, formats: ['percentage', 'count'] },
      result_query: { enabled: 1, condition_item_keys: ['name', 'email'] },
      signatory_list: { enabled: 1, item_keys: ['radio'] },
    },
  }
  const { notification_config: notifications, submitted_config: submitted, ext_config: ext } = structuredClone(form)
  const settings = {
    agreement: { configKey: 'privacy_policy', savedParameters: structuredClone(form.common_config.privacy_policy) },
    classificationTags: { savedParameters: submitted.category_and_tag }, systemFeedback: submitted.show_submission_status_text,
    managerNotification: { savedParameters: notifications.admin_notification },
    automationNotification: { savedParameters: notifications.user_notification },
    feedback: { savedParameters: notifications.customized_feedback }, promotion: { savedParameters: notifications.promotion_link },
    signatoryList: ext.signatory_list,
    enhancements: { resultDisplay: ext.result_display, resultQuery: ext.result_query, viewQrcode: notifications.submission_view_qrcode },
  }
  const notificationTemplates = { customized: {
    admin: { submitted_success: { email: admin } }, user: { submitted_success: { email: user } },
  } }
  const failures = []
  const verify = value => runWithAssertionRecorder('activity-single-publish', record => {
    if (record.status === 'failed') failures.push(record.name)
  }, () => assertStoredSettings(value, settings, { published, notificationTemplates }))
  verify(form)
  assert.deepEqual(failures, [])
  for (const section of ['common_config', 'submitted_config', 'notification_config', 'ext_config']) {
    for (const key of Object.keys(form[section])) {
      const changed = structuredClone(form)
      delete changed[section][key]
      failures.length = 0
      try { verify(changed) } catch (error) { assert.match(error.message, /协议|通知|邮件/) }
      assert.ok(failures.length, `未识别 ${key} 丢失`)
    }
  }
})
