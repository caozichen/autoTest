import assert from 'node:assert/strict'
import test from 'node:test'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { openFeedbackEditor } from '../../scripts/support/form-post-collection-settings.mjs'

const current = ['自訂回饋', '啟用自訂回饋', '編輯自訂回饋內容']
const legacy = ['自訂反饋', '啟用自訂反饋', '編輯自訂反饋內容']

test('feedback settings opens the intended editor and reports each outdated label', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  for (const [name, labels, expected, locale, icons] of [
    ['1120 Hong Kong labels', current, current, 'zh-HK', true],
    ['1119 Hong Kong labels without icons', legacy, current, 'zh-HK', false],
    ['unrecognized copy with stable icons', ['標題誤字', '開關誤字', '按鈕誤字'], current, 'zh-HK', true],
    ['current mainland labels', ['自定义反馈', '启用自定义反馈', '编辑自定义反馈内容'], null, 'zh-CN', true],
    ['current English labels', ['Custom feedback', 'Enable custom feedback', 'Edit custom feedback content'], null, 'en-US', true],
  ]) {
    await t.test(name, async () => {
      const page = await browser.newPage()
      try {
        await page.route('http://feedback.test/', route => route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<section id="unrelated"><header><h1>其他設定</h1><button role="switch">選項</button></header>
              <div class="notification-email-template-editor">unrelated editor</div>
              <button aria-label="編輯"><svg class="lucide-square-pen"></svg></button></section>
            <section id="feedback"><header>${icons ? '<svg class="lucide-circle-check"></svg>' : ''}
              <h1>${labels[0]}</h1><button role="switch" aria-label="${labels[1]}" aria-checked="false"></button></header>
              <button id="edit" hidden aria-label="${labels[2]}">${icons ? '<svg class="lucide-square-pen"></svg>' : ''}</button></section>
            <script>
              localStorage.setItem('arco-locale', '${locale}')
              document.querySelector('#unrelated').onclick = () => { document.body.dataset.wrong = '1' }
              const toggle = document.querySelector('#feedback [role="switch"]')
              const edit = document.querySelector('#edit')
              toggle.onclick = () => { toggle.setAttribute('aria-checked', 'true'); edit.hidden = false }
              edit.onclick = () => { edit.outerHTML = '<div class="${labels === legacy ? 'message-custom-feedback__editor' : 'notification-email-template-editor'}">editor</div>' }
            </script>`,
        }))
        await page.goto('http://feedback.test/')
        const logs = []
        const { editorRoot } = await openFeedbackEditor(page, (level, message, details) => logs.push({ level, message, details }))
        assert.equal(await editorRoot.innerText(), 'editor')
        assert.equal(await page.locator('body').getAttribute('data-wrong'), null)
        const differences = labels.map((value, i) => ({ expected: (expected ?? labels)[i], actual: value }))
          .filter(pair => pair.actual !== pair.expected)
        assert.deepEqual(logs.map(({ details }) => ({ expected: details.expected, actual: details.actual })), differences)
        assert.ok(logs.every(({ level, details }) => level === 'warning' && details.locale === locale))
        if (labels === current) {
          await editorRoot.evaluate(root => {
            root.innerHTML = '<button onclick="document.body.dataset.wrong=1" aria-label="編輯">工具列</button>'
          })
          await openFeedbackEditor(page, (level, message, details) => logs.push({ level, message, details }))
          assert.equal(await page.locator('body').getAttribute('data-wrong'), null)
          assert.deepEqual(logs, [])
          await page.locator('#feedback header').evaluate(header => {
            const toggle = header.querySelector('button')
            header.append(toggle.cloneNode(true))
          })
          await assert.rejects(openFeedbackEditor(page, () => {}), /自定义反馈开关应唯一可见|strict mode violation/)
        }
      } finally {
        await page.close()
      }
    })
  }
})
