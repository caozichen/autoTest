import assert from 'node:assert/strict'
import test from 'node:test'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { checkCategorySearch } from '../../scripts/support/form-settings-channels.mjs'
import { assertAuditStatus, assertAuditTemplates, PUBLISH_APPROVAL_BUTTON } from '../../scripts/support/form-audit-checks.mjs'
import { inspectPublishedVisibility, publishedFieldVisibility, usesLegacySubmissionVisibility } from '../../scripts/support/submission-history-visibility.mjs'
import { inspectDetailSections, SUBMISSION_CHANGE_DETAILS_TAB_LABEL, SUBMISSION_REMARK_TAB_LABEL } from '../../scripts/support/submission-detail-fields.mjs'

test('总分和编号可分别来自不同发布版本，关闭后仍保留历史字段', async () => {
  const history = { current_revision_no: 4, revisions: [1, 2, 3, 4].map(revision_no => ({ revision_no })) }
  const read = async n => n === undefined ? history : {
    revision_no: n,
    snapshot: { form_schema: {
      ext_config: { has_scoring: n === 3 ? 1 : 2 },
      submitted_config: { special_code: { auto_generate_special_code: { enabled: n === 2 ? '1' : 2 } } },
    } },
  }
  assert.deepEqual(await publishedFieldVisibility(read), {
    current: 4, inspected: [4, 3, 2], scoringRevision: 3, numberingRevision: 2,
  })
  history.revisions = [{ revision_no: 4 }]
  assert.deepEqual(await publishedFieldVisibility(read), {
    current: 4, inspected: [4], scoringRevision: null, numberingRevision: null,
  })
  history.revisions.push({ revision_no: 5 })
  await assert.rejects(() => publishedFieldVisibility(read), /已发布版本/)
})

test('发布历史可见性只读取已发布快照，且列表和详情都必须返回布尔字段', async () => {
  const flags = { show_total_score: false, show_special_code: false }
  const requested = []
  const page = {
    async evaluate(_read, { url }) {
      const path = new URL(url).pathname
      requested.push(path)
      const data = path.endsWith('/revisions')
        ? { current_revision_no: 1, draft_revision_no: 2, revisions: [{ revision_no: 1 }] }
        : { revision_no: 1, snapshot: { form_schema: { ext_config: { has_scoring: 2 } } } }
      return { ok: true, code: 0, data }
    },
  }
  const options = { apiBaseUrl: 'https://example.test/api', formId: '1', list: flags, detail: flags }
  await assert.rejects(() => inspectPublishedVisibility(page, { ...options, list: {} }), /列表.*show_total_score/)
  await assert.rejects(() => inspectPublishedVisibility(page, { ...options, detail: { ...flags, show_special_code: 2 } }), /详情.*show_special_code/)
  assert.deepEqual(requested, [])
  assert.deepEqual(await inspectPublishedVisibility(page, options), {
    current: 1, inspected: [1], scoringRevision: null, numberingRevision: null,
  })
  assert.deepEqual(requested, ['/api/be/form/1/revisions', '/api/be/form/1/revisions/1'])
})

test('只有列表和详情都缺少新版标志时才兼容旧版部署', () => {
  const list = { list: [], sort_fields: [] }
  const detail = { submission: {} }
  assert.equal(usesLegacySubmissionVisibility(list, detail), true)
  assert.equal(usesLegacySubmissionVisibility({ ...list, has_feishu_records: false }, detail), false)
  assert.equal(usesLegacySubmissionVisibility(list, { ...detail, show_total_score: false }), false)
  assert.equal(usesLegacySubmissionVisibility({ ...list, show_special_code: null }, detail), false)
})

test('发布审批按钮兼容新旧中文和英文，不匹配提交反馈核准', () => {
  for (const label of ['提交审批', '提交審批', '提交审核', '提交審核', 'Submit for approval']) {
    assert.match(label, PUBLISH_APPROVAL_BUTTON)
  }
  for (const label of ['发布', '提交反馈核准']) assert.doesNotMatch(label, PUBLISH_APPROVAL_BUTTON)
})

test('备注页签支持新版数量且不会匹配操作按钮', () => {
  for (const label of ['备注 ', '備註 (0)', 'Remarks(12)', '备注（2）']) assert.match(label, SUBMISSION_REMARK_TAB_LABEL)
  for (const label of ['新增备注', '编辑备注 (1)', 'Remarks (all)']) assert.doesNotMatch(label, SUBMISSION_REMARK_TAB_LABEL)
})

test('变更详情页签兼容有无全角或半角数量', () => {
  for (const label of ['变更详情', '变更详情（0）', ' 變更詳情 (0) ', 'Change Details (12)']) {
    assert.match(label, SUBMISSION_CHANGE_DETAILS_TAB_LABEL)
  }
  for (const label of ['查看变更详情（0）', '变更详情（全部）', '备注（0）']) {
    assert.doesNotMatch(label, SUBMISSION_CHANGE_DETAILS_TAB_LABEL)
  }
})

test('发布审批与反馈核准使用各自的状态文案', () => {
  for (const [kind, status, text] of [
    ['publication', 'processing', '发布审批中'],
    ['publication', 'rejected', '發佈審批未通過'],
    ['publication', 'passed', 'Publication approved'],
    ['publication', 'exception', '发布审批异常'],
    ['publication', 'terminated', '发布审批已终止'],
    ['publication', 'withdrawn', '发布审批已撤回'],
    ['feedback', 'pending', '反馈核准中'],
    ['feedback', 'approved', '反饋核准通過'],
    ['feedback', 'rejected', 'Rejected'],
  ]) assertAuditStatus({ audit_status: status, audit_status_text: text }, kind)
  assert.throws(() => assertAuditStatus({ audit_status: 'rejected', audit_status_text: '发布审批未通过' }, 'feedback'))
  assert.throws(() => assertAuditStatus({ audit_status: 'processing', audit_status_text: '审批中' }, 'publication'))
})

test('反馈核准只约束系统模板，兼容新旧核准文案，拒绝无关文案或缺少管理链接的模板', () => {
  const admin = { subject: '反馈核准 {{表单名称[form.title]}}', body: '反馈核准 {{表单名称[form.title]}} {{表单链接[form.url]}}' }
  const user = { subject: '{{表单名称[form.title]}}反馈核准未通过', body: '{{表单名称[form.title]}}反馈核准未通过' }
  const templates = {
    original: {
      admin: { submission_audit_approving: { email: admin } },
      user: { submission_audit_rejected: { email: user } },
    },
    customized: { admin: { submission_audit_approving: { email: { subject: '机构自定义内容' } } } },
  }
  assertAuditTemplates(templates)
  admin.subject = '【审核提醒】有新的审核信息待处理{{表单名称[form.title]}}'
  admin.body = '{{表单名称[form.title]}}有新的审核信息待处理，点击链接查看 {{表单链接[form.url]}} 填报详情'
  user.subject = '{{表单名称[form.title]}}未能核准通过'
  user.body = '很抱歉，您未能通过{{表单名称[form.title]}}的核准，非常感谢您的参与！'
  assertAuditTemplates(templates)
  assert.throws(() => assertAuditTemplates({ original: { ...templates.original,
    user: { submission_audit_rejected: { email: { ...user, body: '您已通过{{表单名称[form.title]}}的核准' } } },
  } }))
  const before = admin.body
  admin.body = before.replace('{{表单链接[form.url]}}', '')
  assert.throws(() => assertAuditTemplates(templates))
  admin.body = before
  user.subject = '{{表单名称[form.title]}}审核被拒绝'
  assert.throws(() => assertAuditTemplates(templates))
})

test('分类和标签搜索支持匹配、无结果、清空及重新过滤', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const options = [{ name: 'ABC' }, { name: 'abc 基金' }, { name: '其他' }]
  for (const label of ['分类', '标签']) {
    await page.setContent(`<section>
      <input class="fb-runtime-select-search-input">
      <button class="fb-runtime-select-search-clear">清空</button>
      <div id="options"></div>
    </section>`)
    await page.evaluate(({ options, label }) => {
      const input = document.querySelector('input')
      const render = () => {
        const matches = options.filter(item => item.name.toLowerCase().includes(input.value.toLowerCase()))
        document.querySelector('#options').innerHTML = matches.map(({ name }) =>
          label === '分类' ? '<div role="option">' + name + '</div>' :
            '<label><button role="checkbox"></button>' + name + '</label>').join('') || '<span>暂无匹配项</span>'
      }
      input.oninput = render
      document.querySelector('.fb-runtime-select-search-clear').onclick = () => { input.value = ''; render() }
      render()
    }, { options, label })
    await checkCategorySearch(page.locator('section'), options, label)
  }
})

test('联系人抽屉按题型识别自定义字段键，只展示选中题组实例', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<main><section class="reply-section--contact">
    <div class="reply-kv__row"><span class="reply-kv__label">姓名</span></div>
    <div class="reply-kv__row"><span class="reply-kv__label">固定电话</span></div>
  </section></main>`)
  const items = [
    { item_key: 'cs_contact_name', type_code: 'username', item_label: '姓名' },
    { item_key: 'cs_previous', type_code: 'email', item_label: '邮箱', group_code: 'g', group_index: 1 },
    { item_key: 'cs_person', type_code: 'username', item_label: '姓名', group_code: 'g', group_index: 2 },
    { item_key: 'cs_phone', type_code: 'landline_phone', item_label: '固定电话', group_code: 'g', group_index: 2 },
    { item_key: 'cs_other', type_code: 'input', item_label: '备注', group_code: 'g', group_index: 2 },
  ]
  const evidence = await inspectDetailSections(page, page.locator('main'), { items }, 'contact', undefined, 2)
  assert.equal(evidence.contactGroups, 2)
})

test('香港未迁移的繁体反馈核准邮件保留原有措辞和变量', () => {
  assertAuditTemplates({ original: {
    admin: { submission_audit_approving: { email: {
      subject: '【核准提醒】{{表單名稱[form.title]}}有新的填報待核准',
      body: '{{表單名稱[form.title]}}有新的填報待核准，請按連結查看填報詳情：{{表單連結[form.url]}}',
    } } },
    user: { submission_audit_rejected: { email: {
      subject: '{{表單名稱[form.title]}}未能獲核准',
      body: '很抱歉，您的填報未能通過{{表單名稱[form.title]}}的核准，非常感謝您的參與！',
    } } },
  } })
})
