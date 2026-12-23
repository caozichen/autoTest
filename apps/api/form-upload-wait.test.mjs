import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { uploadAndAssert } from '../../scripts/form-lpxavn-submit.ui.spec.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'
import { checkUploadPreview } from '../../scripts/support/upload-preview.mjs'

test('missing thumbnail uses one deadline and reports progress and blocked checks', async () => {
  const entries = [], logs = []
  await runWithAssertionRecorder('form-lpxavn-submit', a => entries.push(a), () =>
    checkUploadPreview({ evaluateAll: fn => fn([]) }, 'x.png', { error: () => undefined },
      (_, message) => logs.push(message), 500, 100))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].status, 'failed')
  assert.ok(logs.some(message => /缩略图.*已等待.*剩余/.test(message)))
  assert.equal(logs.filter(message => message.includes('前置条件失败')).length, 3)
})

test('failed private image exits early, keeps resource evidence and continues the script', { timeout: 15000 }, async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const directory = await mkdtemp(join(tmpdir(), 'autotest-image-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'answer.png')
  await writeFile(path, 'fixture')
  await page.route('https://private.test/**', route => route.abort('connectionclosed'))
  await page.setContent(`<main><input type="file"><span class="fb-runtime-upload-status">上传中</span>
    <script>document.querySelector('input').onchange = () => {
      new Image().src = 'https://private.test/other.png'
      new Image().src = 'https://private.test/hash.png?response-content-disposition=attachment%3B+filename%3Danswer.png'
    }</script></main>`)
  const resources = [], entries = [], logs = []
  page.on('requestfailed', request => resources.push(request.url()))
  const before = page.listenerCount('requestfailed')
  await runWithAssertionRecorder('form-submission-reply-create', a => entries.push(a), async () => {
    await uploadAndAssert(page.locator('main'), path, '图片上传', (_, message) => logs.push(message))
    await page.locator('input').setInputFiles([])
  })
  assert.equal(page.listenerCount('requestfailed'), before)
  assert.ok(resources.some(url => url.includes('hash.png')))
  const failures = entries.filter(a => a.status === 'failed')
  assert.equal(failures.length, 1)
  assert.match(failures[0].name, /ERR_CONNECTION_CLOSED/)
  assert.equal(logs.filter(message => message.includes('前置条件失败')).length, 3)
})

for (const label of ['图片上传', '文件上传']) {
  test(`${label} waits for completion beyond the former five-second thumbnail limit`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'autotest-upload-wait-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const fileName = label === '图片上传' ? 'slow-image.png' : 'slow-file.txt'
    const filePath = join(directory, fileName)
    const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII='
    await writeFile(filePath, label === '图片上传' ? Buffer.from(imageUrl.split(',')[1], 'base64') : 'slow upload fixture')
    const browser = await launchGoogleChrome()
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.setContent(`<!doctype html><main>
      <input type="file"><span class="fb-runtime-upload-status" hidden>上传中</span>
      <div class="fb-runtime-upload-image-preview"></div>
      <script>
        document.querySelector('input').onchange = event => {
          const file = event.target.files[0]
          const status = document.querySelector('.fb-runtime-upload-status')
          status.hidden = false
          setTimeout(() => {
            status.textContent = file.name
            if (file.type.startsWith('image/')) {
              const image = new Image()
              image.alt = file.name
              image.src = ${JSON.stringify(imageUrl)}
              document.querySelector('.fb-runtime-upload-image-preview').append(image)
            }
          }, 6000)
        }
      </script></main>`)
    const assertions = []
    await runWithAssertionRecorder('form-submission-reply-create', entry => assertions.push(entry),
      () => uploadAndAssert(page.locator('main'), filePath, label))
    assert.equal(assertions.some(entry => entry.status === 'failed'), false, JSON.stringify(assertions))
    assert.match(await page.locator('.fb-runtime-upload-status').textContent(), /slow-/)
    if (label === '图片上传') {
      assert.equal(await page.locator('img').count(), 1)
      assert.equal(await page.locator('img').getAttribute('alt'), fileName)
    }
  })
}
