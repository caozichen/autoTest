import { expect } from './recorded-expect.mjs'

export const PUBLISH_APPROVAL_BUTTON = /^(?:提交审核|提交審核|提交审批|提交審批|Submit for approval)$/i

const publication = {
  processing: ['发布审批中', '發佈審批中', 'Pending publication approval'],
  passed: ['发布审批通过', '發佈審批通過', 'Publication approved'],
  rejected: ['发布审批未通过', '發佈審批未通過', 'Publication rejected'],
  withdrawn: ['发布审批已撤回', '發佈審批已撤回', 'Publication approval withdrawn'],
  exception: ['发布审批异常', '發佈審批異常', 'Publication approval error'],
  terminated: ['发布审批已终止', '發佈審批已終止', 'Publication approval terminated'],
}
const feedback = {
  pending: ['反馈核准中', '反饋核准中', 'Pending Approval'],
  approved: ['反馈核准通过', '反饋核准通過', 'Approved'],
  rejected: ['反馈核准未通过', '反饋核准未通過', 'Rejected'],
}

export function assertAuditStatus(record, kind) {
  const status = record?.audit_status
  const text = record?.audit_status_text
  const isPublication = kind === 'publication'
  const label = isPublication ? '发布审批' : '反馈核准'
  if (!status) {
    if (record) expect(text ?? '', `无${label}状态时不应残留状态文案`).toBe('')
    return
  }
  const labels = (isPublication ? publication : feedback)[status] ?? []
  expect(labels, `${label}状态 ${status} 应对应正确的状态文案`).toContain(text)
}

export function assertAuditTemplates(templates) {
  // 仅检查系统原始邮件，机构自行编辑的 customized 内容不受文案约束。
  const cases = [
    ['admin', 'submission_audit_approving', /反馈核准|反饋核准|feedback approval|submission approval/i],
    ['user', 'submission_audit_rejected', /反馈核准未通过|反饋核准未通過|(?:feedback|submission).*(?:rejected|not approved)/i],
  ]
  for (const [role, event, wording] of cases) {
    const originals = templates?.original?.[role]
    const email = originals?.[event]?.email ?? originals?.[`form.${event}`]?.email
    // 12 月迁移只处理 zh_CN 反馈核准模板。香港默认文案保留原有核准措辞。
    const traditional = String(email?.subject ?? '').includes('表單名稱[form.title]')
    const hkWording = role === 'admin' ? /反饋核准|待核准/ : /反饋核准未通過|未能獲核准|未能通過.*核准/
    for (const key of ['subject', 'body']) {
      const text = String(email?.[key] ?? '')
      // 系统模板迁移期间允许新旧文案共存，旧文案按角色及字段限定。
      const legacy = role === 'admin'
        ? { subject: /【审核提醒】有新的审核信息待处理/, body: /有新的审核信息待处理，点击链接查看/ }
        : { subject: /\{\{表单名称\[form\.title\]\}\}未能核准通过$/, body: /您未能通过\{\{表单名称\[form\.title\]\}\}的核准/ }
      const accepted = traditional ? hkWording : new RegExp(`${wording.source}|${legacy[key].source}`, 'i')
      expect(text, `${role} 的 ${event} 默认邮件 ${key} 应使用反馈核准文案`).toMatch(accepted)
      expect(text, `${event} 的 ${key} 应保留表单名称变量`).toContain('[form.title]')
    }
    if (role === 'admin') {
      expect(String(email?.body ?? ''), '反馈待核准邮件应保留处理链接变量').toContain('[form.url]')
    }
  }
}
