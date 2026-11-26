import assert from 'node:assert/strict'
import test from 'node:test'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { checkAttachmentDownload, checkContactNotification, checkRevisionComparison } from '../../scripts/support/submission-release-checks.mjs'

test('checks contact selection, the downloaded filename, and both directions of a two-version comparison', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<table><tr><td><label class="arco-checkbox">选择
    <input style="position:absolute;width:0;height:0;opacity:0" type="checkbox" onchange="notify.disabled=!this.checked"></label></td></tr></table>
    <button class="submission-preview-notify-button" id="notify" disabled onclick="options.hidden=!options.hidden">发通知</button>
    <div id="options" class="arco-dropdown" hidden><span class="arco-dropdown-option">发短信</span><span class="arco-dropdown-option">发邮件</span></div>
    <main><a download="附件 空格.txt" href="data:text/plain,fixture">附件 空格.txt</a></main>
    <div class="info-card__metadata"><button class="form-version__trigger" onclick="modal.hidden=false">V2</button></div>
    <div id="modal" class="form-version-modal" hidden>
      <div class="revision-history__header"><strong>V2</strong></div><div class="revision-history__header"><strong>V1</strong></div>
      <button onclick="display(false)">版本比较</button><button aria-label="交换比较方向" title="交换比较方向" onclick="display(true)">⇄</button>
      <button onclick="modal.hidden=true">关闭</button><div id="diff"></div></div>
    <script>
      function display(reversed) {
        function change(subject, kind, before, after) {
          return '<article class="revision-diff__change"><header><span class="arco-tag">'+kind+'</span><strong>字段</strong><span>'+subject+'</span></header>'
            + '<div class="revision-diff__before"><pre>'+before+'</pre></div><div class="revision-diff__after"><pre>'+after+'</pre></div></article>'
        }
        diff.innerHTML = (reversed ? ['V2','V1'] : ['V1','V2']).map(v=>'<div class="revision-history__selector"><span class="arco-select">'+v+' · 2026-11</span></div>').join('')
          + (reversed ? change('新字段','删除','文本字段','无') : change('新字段','新增','无','文本字段'))
          + (reversed ? change('字段说明','修改','这样填写','空') : change('字段说明','修改','空','这样填写'))
      }
    </script>`)
  assert.deepEqual((await checkContactNotification(page, page.locator('tr'), true, 'zh-CN', 'CN_PROD')).channels, ['发短信', '发邮件'])
  await page.getByText('发短信', { exact: true }).evaluate(option => option.remove())
  for (const code of ['TEST', 'HK_PROD']) {
    assert.deepEqual((await checkContactNotification(page, page.locator('tr'), true, 'zh-CN', code)).channels, ['发邮件'])
  }
  await page.locator('#notify').evaluate(button => button.remove())
  assert.equal((await checkContactNotification(page, page.locator('tr'), false, 'zh-CN')).enabled, false)
  assert.equal(await checkAttachmentDownload(page, page.locator('main'), '附件 空格.txt'), '附件 空格.txt')
  const compared = await checkRevisionComparison(page, 'zh-CN', { addedSubject: '新字段', emptySubject: '字段说明', emptySide: 'before' })
  assert.equal(compared.older, 'V1')
  assert.equal(compared.newer, 'V2')
})
