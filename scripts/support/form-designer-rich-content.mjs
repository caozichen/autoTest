import { expect as check, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

const attachmentName = '报名说明.txt'
const tableText = '资料领取时间'
export const designerFontSizes = { title: '32px', subtitle: '20px' }

export async function clickRichCommand(page, editor, key, name) {
  const root = editor.locator('xpath=ancestor::div[contains(@class,"fb-richtext-editor")][1]')
  const direct = root.locator(`[data-toolbar-item="${key}"] button`).or(root.getByRole('button', { name })).filter({ visible: true })
  if (await direct.count()) return clickWhenReady(direct)
  await clickWhenReady(root.getByRole('button', { name: /更多|More/i }))
  await clickWhenReady(page.getByRole('dialog').locator(`[data-toolbar-item="${key}"] button`))
}

export async function setDesignerFonts(page) {
  const info = page.locator('.fb-runtime-form-info').filter({ has: page.locator('.ProseMirror[contenteditable="true"]') })
  await clickWhenReady(info, { position: { x: 2, y: 2 } })
  for (const [key, label] of [['title', /主标题字号|主標題字號|^Title font size/i], ['subtitle', /副标题字号|副標題字號|Subtitle font size/i]]) {
    const input = page.locator('.fb-edit-aside label').filter({ hasText: label }).locator('input')
    await input.fill(String(parseInt(designerFontSizes[key], 10)))
    await input.blur()
    await check(info.locator(`.fb-runtime-form-${key}`), '编辑后对应标题字号应生效').toHaveCSS('font-size', designerFontSizes[key])
  }
}

// Exercise the same public element method the host uses to form its save payload.
// Reading the payload at the boundary leaves the published three-page form unchanged.
export async function checkDesignerLength(page, editor, max, label) {
  const readValidation = () => page.locator('form-designer').evaluate(designer => {
    try {
      const data = designer.getSubmitPayload()
      return { ok: Boolean(data?.itemsPayload), code: null }
    } catch (error) {
      return { ok: false, code: error.code, message: error.message }
    }
  })
  await editor.fill('界'.repeat(max + 1))
  await editor.blur()
  await check.poll(readValidation, { message: `${label}超限必须拦截保存并保留实际字数` }).toMatchObject({
    ok: false, code: 'FORM_DESIGNER_INVALID_RICH_TEXT_LENGTH', message: check.stringMatching(new RegExp(`${max}.*${max + 1}`)),
  })
  await check(editor, `${label}超限内容不能被截断`).toHaveText('界'.repeat(max + 1))
  await editor.fill('界'.repeat(max))
  await editor.blur()
  await check.poll(readValidation, { message: `${label}达到上限应允许生成保存数据` }).toEqual({ ok: true, code: null })
}

export async function checkPaymentLength(page, logger) {
  const palette = page.locator('button[data-component-type="payment"]')
  if (!await palette.isVisible() || !await palette.isEnabled()) {
    logger('info', '本机构的普通表单未开放付款档位，未执行付款档位 200/201 边界')
    return
  }
  await clickWhenReady(palette)
  const card = page.locator('.form-field[data-component-type="payment"][data-container-path=""]')
  await check(card).toHaveCount(1)
  const tier = card.locator('.payment-tier-handle').first().locator('xpath=../../..')
  await checkDesignerLength(page, tier.locator('.ProseMirror[contenteditable="true"]'), 200, '付款档位描述')
  await clickWhenReady(card.locator('button[aria-label]').filter({ has: page.locator('svg.lucide-trash-2') }))
  await check(card, '临时付款题应在普通表单保存前移除').toHaveCount(0)
}

async function createVideoSample(page) {
  // Capture a generated canvas only; no camera, microphone or external media dependency.
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(10)
    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4' })
      const chunks = []
      recorder.ondataavailable = event => chunks.push(event.data)
      const ended = new Promise((resolve, reject) => {
        recorder.onstop = resolve
        recorder.onerror = event => reject(event.error)
      })
      // Chrome may not encode a frame before the original three timers expire under load.
      // Keep painting until the recorder delivers data, with a bounded startup window.
      const track = stream.getVideoTracks()[0]
      const colors = ['#004488', '#339966', '#ffffff']
      const deadline = performance.now() + 5000
      recorder.start(250)
      for (let i = 0; i < colors.length || performance.now() < deadline; i++) {
        ctx.fillStyle = colors[i % colors.length]
        ctx.fillRect(0, 0, 32, 32)
        track.requestFrame()
        await new Promise(resolve => setTimeout(resolve, 120))
        if (i >= colors.length - 1 && chunks.some(chunk => chunk.size > 0)) break
      }
      recorder.stop()
      await ended
      return [...new Uint8Array(await new Blob(chunks).arrayBuffer())]
    } finally {
      stream.getTracks().forEach(track => track.stop())
    }
  })
  check(bytes.length, '本地生成的 MP4 样本必须非空').toBeGreaterThan(0)
  return { name: 'form-introduction.mp4', mimeType: 'video/mp4', buffer: Buffer.from(bytes) }
}

export async function addDesignerMedia(page, editor, { networkObserver, signal } = {}) {
  await editor.press('ControlOrMeta+End')
  await editor.press('Enter')
  await editor.press('Enter')
  await editor.evaluate(element => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', '<table><tbody><tr><td>资料领取时间</td><td>09:30</td></tr></tbody></table>')
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
  await check(editor.locator('table td').first()).toHaveText(tableText)
  const media = {}
  for (const [key, name, label, file] of [
    ['video', /视频|影片|Video/i, '视频', await createVideoSample(page)],
    ['attachment', /附件|Attachment/i, '附件', { name: attachmentName, mimeType: 'text/plain', buffer: Buffer.from('请于 09:30 领取资料。') }],
  ]) {
    await editor.press('ControlOrMeta+End')
    await clickRichCommand(page, editor, key, name)
    const dialog = page.getByRole('dialog').filter({ has: page.locator('input[type="file"]') })
    await dialog.locator('input[type="file"]').setInputFiles(file)
    await clickWhenReady(dialog.getByRole('button', { name: /^(确定|確認|确认|確定|Confirm)$/i }))
    await check(dialog, `${label}写入正文后应关闭插入窗口`).toBeHidden()
    const node = key === 'video' ? editor.locator('video') : editor.getByRole('link', { name: attachmentName })
    const attr = key === 'video' ? 'src' : 'href'
    await check(node, `${label}应使用上传完成后的地址`).toHaveAttribute(attr, /^https?:\/\//)
    media[key] = await node.getAttribute(attr)
    if (key === 'video') {
      // Don't mutate the editor while Chrome is fetching the inserted clip.
      if (networkObserver) {
        const complete = await networkObserver.waitForIdle({
          signal, quietMs: 500, timeoutMs: scaleTimeout(45_000),
          shouldWaitFor: request => request.resourceType === 'media' && request.url.href === media.video,
        })
        check(complete, '插入附件前应完成正文视频的网络请求').toBe(true)
      }
      // ProseMirror selects the inserted atom. Create a following text block
      // before inserting an attachment so its selection cannot replace the video.
      await editor.press('ArrowRight')
      await editor.press('Enter')
    }
  }
  await check(editor.locator('video'), '插入附件后应保留原视频').toHaveAttribute('src', media.video)
  return { ...media, ...designerFontSizes, attachmentName, tableText }
}

export async function assertStoredDesignerContent(page, form, contract, label) {
  const title = form?.theme_config?.form_title
  for (const key of ['title', 'subtitle']) check(title?.[key]?.font_size, `${label}字号 ${key}`).toBe(contract[key])
  const saved = await page.evaluate(html => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return {
      cells: [...doc.querySelectorAll('table td')].map(td => td.textContent),
      video: doc.querySelector('video')?.getAttribute('src'),
      attachment: [...doc.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')]),
    }
  }, form.description ?? '')
  check(saved.cells, `${label}应保留两列表格`).toEqual([contract.tableText, '09:30'])
  check(saved.video, `${label}应保留视频资源`).toBe(contract.video)
  check(saved.attachment, `${label}应保留原附件名称和地址`).toContainEqual([contract.attachmentName, contract.attachment])
}

export async function assertPublicDesignerContent(page, contract) {
  if (!contract) return
  const assertFontSizes = async label => {
    for (const key of ['title', 'subtitle']) {
      await check(page.locator(`.fb-runtime-form-${key}`), `${label} ${key} 字号应与保存值一致`).toHaveCSS('font-size', contract[key])
    }
  }
  await assertFontSizes('公开页')
  const originalViewport = page.viewportSize()
  if (originalViewport && originalViewport.width > 768) {
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await assertFontSizes('窄屏公开页')
    } finally {
      await page.setViewportSize(originalViewport)
    }
  }
  const content = page.locator('.fb-runtime-form-content')
  await check(content.locator('table td')).toHaveText([contract.tableText, '09:30'])
  await check(content.locator('video[controls]')).toHaveAttribute('src', contract.video)
  await check(content.getByRole('link', { name: contract.attachmentName })).toHaveAttribute('href', contract.attachment)
}
