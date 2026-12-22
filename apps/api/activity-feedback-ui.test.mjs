import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectReply } from '../../scripts/support/activity-enrollment-lists.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

const siteBaseUrl = 'https://activity.example.test'
const channel = { code: 'join', title: '活动渠道', link: siteBaseUrl + '/form/?id=F1&channel_code=join' }
const options = { environmentCode: 'TEST', siteBaseUrl, apiBaseUrl: siteBaseUrl + '/api', extraHTTPHeaders: { Authorization: 'fixture' } }

test('活动反馈列表及详情按发布历史检查总分和自动编号，核对渠道和核准页签', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const row = (label, value) => '<div class="reply-kv__row"><span class="reply-kv__label">' + label +
    '</span><span class="reply-kv__value">' + value + '</span></div>'
  const requested = []
  let detail
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' })
    const suffix = path.replace('/api/be/form/F1/', '')
    requested.push(suffix)
    const data = {
      'submission/R1': detail,
      revisions: { current_revision_no: 2, revisions: [{ revision_no: 2 }, { revision_no: 1 }] },
      'revisions/2': { revision_no: 2, snapshot: { form_schema: { ext_config: { has_scoring: 2 } } } },
      'revisions/1': { revision_no: 1, snapshot: { form_schema: { ext_config: { has_scoring: 1 },
        submitted_config: { special_code: { auto_generate_special_code: { enabled: 1 } } } } } },
    }[suffix]
    return route.fulfill({ json: { code: 0, data } })
  })
  await page.goto(siteBaseUrl)
  for (const enabled of [false, true]) {
    requested.length = 0
    const audit = enabled ? { audit_status: 'pending', audit_status_text: '反饋核准中',
      audit_type: 'admin', audit_type_text: '反饋核准（管理員）' } : null
    const flags = { show_total_score: true, show_special_code: true }
    const record = { id: 'R1', form_id: 'F1', revision_no: 2, channel, special_code: 'ID-1', audit_info: audit }
    detail = { ...flags, submission: record, audit_info: audit, items: [
      { item_key: 'channel', label: '渠道', value: [{ answer: channel.code }] },
    ] }
    const tabs = ['基本資訊', '變更日誌', ...(enabled ? ['核準記錄'] : []), '備註 (0)']
    await page.setContent(`<main><table><tbody><tr class="arco-table-tr"><td>甲</td><td class="table-operation-bar">
      <button onclick="fetch('/api/be/form/F1/submission/R1').then(()=>document.querySelector('aside').hidden=false)">檢視</button>
      ${enabled ? '<button aria-label="回饋核准"></button>' : ''}</td></tr></tbody></table></main>
      <aside hidden class="submission-reply-detail-drawer"><div class="arco-drawer">
        <div class="reply-detail-page__tabs">${tabs.map(label => '<span class="arco-tabs-tab">' + label + '</span>').join('')}</div>
        <div class="reply-section--system">${row('渠道', channel.title)}${row('總分', '未計分')}${row('自動編號', 'ID-1')}</div>
        <button class="arco-drawer-close-btn" onclick="document.querySelector('aside').hidden=true">关闭</button>
      </div></aside>`)
    const failures = []
    const context = { page, options, apiBaseUrl: options.apiBaseUrl, activity: { formId: 'F1', revisionNo: 2, adminLocale: 'zh-HK' },
      form: { items: [], settings: { channel } }, auditEnabled: enabled,
      enrollment: { submissionId: 'R1' }, assertions: { primaryContactName: '甲' } }
    await runWithAssertionRecorder('activity-enrollment-manage', assertion => {
      if (assertion.status === 'failed') failures.push(assertion.name)
    }, () => inspectReply(context, { ...flags, list: [record] }))
    assert.deepEqual(failures, [])
    assert.deepEqual(requested, ['submission/R1', 'revisions', 'revisions/2', 'revisions/1'])
  }
})
