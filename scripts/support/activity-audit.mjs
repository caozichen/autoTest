import { assertAuditStatus } from './form-audit-checks.mjs'
import { expect } from './recorded-expect.mjs'

// 后台界面、能力标签和接口枚举分别来自不同语言包，繁体用字也有差异。
export const activityAuditCopy = {
  'zh-CN': {
    submit: '提交审批', ability: '反馈核准', action: '反馈核准', tab: '核准记录',
    admin: '反馈核准（管理员）', assign: '反馈核准（指定人员）',
  },
  'zh-HK': {
    submit: '提交審批', ability: '反饋核准', action: '回饋核准', tab: '核準記錄',
    admin: '反饋核准（管理員）', assign: '反饋核准（指定人員）',
  },
  'en-US': {
    submit: 'Submit for approval', ability: 'Audit', action: 'Feedback Approval', tab: 'Approval Records',
    admin: 'Administrator Approval', assign: 'Specified Approver',
  },
}

export function assertActivityPublication(audit) {
  expect(audit, '活动应返回发布审批状态').toHaveProperty('audit_status')
  assertAuditStatus(audit, 'publication')
  const actions = {
    submit_audit: ['提交发布审批', '提交發佈審批', 'Submit for Approval'],
    wait_audit: ['等待发布审批', '等待發佈審批', 'Wait for Approval'],
  }
  if (actions[audit?.audit_next_action]) {
    expect(actions[audit.audit_next_action], '活动发布审批下一步操作文案').toContain(audit.audit_next_action_text)
  }
  if (audit?.audit_publish_status === 'pending_submit') {
    expect(['待提交发布审批', '待提交發佈審批', 'Pending Approval Submission'],
      '活动待提交发布审批文案').toContain(audit.audit_publish_status_text)
  }
}

export function assertActivityAuditConfig(form) {
  const ability = form.abilities?.find(item => item.code === 'audit')
  // 独立回读只发登录凭据，接口使用机构默认语言，不一定跟随后台界面。
  expect(Object.values(activityAuditCopy).map(copy => copy.ability), '活动反馈核准能力名称').toContain(ability?.title)
  const types = form.automation_config?.audit?.audit_type?.types
  for (const code of ['admin', 'assign']) {
    const type = types?.find(item => item.code === code)
    // 核准方式在创建时随配置保存，接口语言和保存时的语言可能不同。
    expect(Object.values(activityAuditCopy).map(copy => copy[code]), `活动默认反馈核准方式 ${code}`).toContain(type?.title)
  }
}

export function assertActivityFeedback(audit) {
  assertAuditStatus(audit, 'feedback')
  if (!audit) return
  expect(['admin', 'assign'], '反馈核准方式代码').toContain(audit.audit_type)
  expect(Object.values(activityAuditCopy).map(copy => copy[audit.audit_type]),
    '反馈核准方式文案').toContain(audit.audit_type_text)
}

export async function checkActivityAuditAction(row, audit, locale) {
  const buttons = row.locator('.table-operation-bar')
  const action = buttons.getByRole('button', { name: activityAuditCopy[locale].action, exact: true })
  await expect(buttons.getByRole('button', { name: /^(核准信息|核準資訊|Approval Info)$/i }),
    '反馈列表不应使用旧核准入口文案').toHaveCount(0)
  if (audit?.audit_status !== 'pending') {
    await expect(action, '非待核准的反馈不提供核准操作').toHaveCount(0)
  } else if (audit.audit_type === 'admin') {
    // 指定人员核准只对本人可见，不以当前登录者一定是指定人为前提。
    await expect(action, '待管理员核准的反馈应显示反馈核准操作').toBeVisible()
  }
}

export async function checkActivityAuditTab(scope, enabled, locale) {
  const tabs = scope.locator('.reply-detail-page__tabs .arco-tabs-tab')
  // 无核准时只有基本信息、变更日志和备注，避免旧名称的页签被当作已隐藏。
  await expect(tabs, '活动反馈详情页签数量与反馈核准能力一致').toHaveCount(enabled ? 4 : 3)
  const approval = tabs.filter({ hasText: /核准记录|核準記錄|Approval Records/i })
  if (enabled) {
    await expect(approval, '活动已开启反馈核准，应显示核准记录').toBeVisible()
    await expect(approval, '活动核准记录页签文案符合后台语言').toHaveText(activityAuditCopy[locale].tab)
  } else {
    await expect(approval, '活动未开启反馈核准，应隐藏核准记录').toHaveCount(0)
  }
}
