import assert from 'node:assert/strict'
import test from 'node:test'
import { designerSwitch } from '../../scripts/support/designer-switch.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'

test('designer switches follow nested and for/id labels without selecting neighboring switches', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<form-designer></form-designer>')
  await page.evaluate(() => {
    const root = document.querySelector('form-designer').attachShadow({ mode: 'open' })
    root.innerHTML = `<aside class="fb-edit-aside">
      <label>是否必填<button role="switch" id="legacy"></button></label>
      <div><span><label for="v-1">採集稱謂</label><button>?</button></span>
        <button role="switch" id="v-1"></button></div>
      <div><span><label for="v-2">设置限制</label></span>
        <span id="v-2"><button role="switch" id="limit"></button></span></div>
      <label>Required<button role="switch" id="other"></button></label>
    </aside><label>採集稱謂<button role="switch"></button></label>`
  })
  assert.equal(await designerSwitch(page, /是否必填/).getAttribute('id'), 'legacy')
  assert.equal(await designerSwitch(page, /採集稱謂/).getAttribute('id'), 'v-1')
  assert.equal(await designerSwitch(page, /设置限制/).getAttribute('id'), 'limit')
  assert.equal(await designerSwitch(page, /是否必填|Required/).count(), 2)
  assert.equal(await designerSwitch(page, /不存在/).count(), 0)
})
