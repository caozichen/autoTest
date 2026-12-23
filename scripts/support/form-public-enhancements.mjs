import jsQR from 'jsqr'
import { expect } from './recorded-expect.mjs'
import { expect as requireExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady, observeUiReadiness } from './ui-readiness.mjs'
import { readResponseText } from './navigation-response-body.mjs'
import { waitForPageResponsesBeforeNavigation } from './page-response-completion.mjs'

export function choiceStock(payload) {
  const data = payload?.data ?? payload
  return Object.fromEntries((data?.items ?? []).filter(item =>
    ['radio', 'checkbox', 'select'].includes(item.type_code)
    && Number(item.common_config?.option_quota?.enabled) === 1)
    .map(item => [item.item_key, Object.fromEntries((item.option?.choices ?? [])
      .filter(choice => !['option_other', '-1'].includes(String(choice.value)))
      .map(choice => [choice.value, Number(choice.remaining_quantity)]))]))
}

export function assertStockChange(before, after, answers, label) {
  expect(Object.keys(after).sort(), `${label}名额题目必须保持一致`).toEqual(Object.keys(before).sort())
  for (const [itemKey, options] of Object.entries(before)) {
    const selected = new Set(answers?.[itemKey]?.value ?? [])
    for (const [value, quantity] of Object.entries(options)) {
      requireExpect(Number.isFinite(quantity), `${label}初始余量必须有效`).toBe(true)
      expect(after[itemKey]?.[value], `${label} ${itemKey}/${value} 只扣减本次选中项`)
        .toBe(quantity - (selected.has(value) ? 1 : 0))
    }
  }
}

export async function fillChoiceSupplements(page, enhancements, { prefix = '公开补充', boundary = true } = {}) {
  const result = {}
  for (const item of enhancements?.choices ?? []) {
    if (!item.supplementValues?.length) continue
    const field = page.locator(`[data-item-key="${item.itemKey}"]`).first()
    const inputs = field.locator('[data-choice-supplement] input:visible')
    const count = await inputs.count()
    requireExpect(count, `${item.type}已选普通选项必须显示补充输入框`).toBeGreaterThan(0)
    result[item.itemKey] = []
    for (let index = 0; index < count; index++) {
      const input = inputs.nth(index)
      if (boundary && index === 0) {
        await input.fill('🙂'.repeat(1001))
        expect(Array.from(await input.inputValue()).length, '补充输入按 Unicode 字符截断至 1000').toBe(1000)
      }
      const text = `${prefix}-${item.type}-${index + 1}🙂`
      await input.fill(text)
      await expect(input, '补充文字应在真实输入框回显').toHaveValue(text)
      result[item.itemKey].push(text)
    }
  }
  return result
}

export function assertSupplementPayload(answers, supplements) {
  for (const [itemKey, texts] of Object.entries(supplements)) {
    const answer = answers?.[itemKey]
    const values = answer?.supplements ?? {}
    expect(Object.values(values).sort(), '提交请求必须包含 UI 输入的所有补充文字').toEqual(texts.slice().sort())
    expect(Object.keys(values).every(key => answer.value.includes(key)), '未选中项不得携带补充文字').toBe(true)
  }
}

export async function readPublicStock(page, formId) {
  const response = await page.evaluate(async id => {
    const result = await fetch(`/api/f/form/${encodeURIComponent(id)}?skip_visit=1`)
    return { ok: result.ok, body: await result.json() }
  }, formId)
  requireExpect(response.ok && Number(response.body?.code) === 0, '公开选项余量独立回读必须成功').toBe(true)
  return choiceStock(response.body)
}

// All submissions and queries below originate from visible controls. GET reads
// verify their effects; no request is replayed or rewritten to simulate UI work.
export async function decodeQrImage(image) {
  const pixels = await image.evaluate(async img => {
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0)
    return { width: canvas.width, height: canvas.height, data: Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data) }
  })
  const decoded = jsQR(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height)
  requireExpect(Boolean(decoded), '实际二维码图片必须可解码').toBe(true)
  return new URL(decoded.data)
}

export async function inspectPublicEnhancements({ page, browser, formId, submissionId,
  submissionBody, resultResponse, enhancements, data, supplements, artifactWriter,
  networkObserver, signal, logger, ignoreHTTPSErrors, activityStats }) {
  if (!enhancements) return
  const origin = new URL(page.url()).origin
  const result = JSON.parse(await readResponseText(resultResponse)).data
  const settle = async target => requireExpect(await waitForPageResponsesBeforeNavigation(target,
    networkObserver, { origins: [origin], timeoutMs: scaleTimeout(45_000), signal, logger }),
  '结果页面接口及资源必须完成').toBe(true)
  const summary = { formId, submissionId, supplements, checks: [] }
  if (enhancements.resultQuerySkipReason) summary.resultQuerySkipReason = enhancements.resultQuerySkipReason
  if (Number(enhancements.resultDisplay?.enabled) === 1) {
    await expect(page.locator('[data-public-result-card]'), '提交成功页显示自动统计').toBeVisible()
    const questions = result?.result_display?.questions ?? []
    for (const choice of enhancements.choices) {
      const question = questions.find(q => q.item_key === choice.itemKey)
      requireExpect(question, '每个启用的公开选择题都应参与即时统计').toBeTruthy()
      if (activityStats) {
        const baseline = activityStats.before?.questions.find(q => q.item_key === choice.itemKey)
        const increment = activityStats.pendingPayment ? 0 : 1
        const answered = activityStats.completed
        expect(question.answered_count, '活动按成功答卷统计，待付款暂不计票').toBe(answered)
        const selected = activityStats.answers[choice.itemKey].value
        if (baseline) {
          expect(question.options.map(option => option.value), '提交前后统计选项应一致')
            .toEqual(baseline.options.map(option => option.value))
        }
        for (const option of question.options) {
          const delta = selected.includes(option.value) ? increment : 0
          const previous = baseline?.options.find(item => item.value === option.value)
          if (previous && baseline.answered_count + increment === answered) {
            expect(option.count, `${choice.type}/${option.value} 选择人数`).toBe(previous.count + delta)
          } else {
            expect(option.count, `${choice.type}/${option.value} 计票应包含本次选择`).toBeGreaterThanOrEqual(delta)
            expect(option.count, `${choice.type}/${option.value} 计票上限`).toBeLessThanOrEqual(answered)
          }
          expect(option.percentage, `${choice.type}/${option.value} 按答卷数计算占比`)
            .toBeCloseTo(answered ? option.count * 100 / answered : 0, 1)
        }
        continue
      }
      expect(question.answered_count, '后台代填与公开答卷均参与计票').toBe(2)
      if (choice.type === 'checkbox') {
        expect(question.options.reduce((sum, option) => sum + Number(option.percentage), 0),
          '多选按答卷计百分比，三个已选项合计 300%').toBe(300)
      }
    }
    summary.checks.push('即时结果显示及多选百分比')
  }
  if (Number(enhancements.viewQrcode?.enabled) === 1) {
    const issued = submissionBody.data
    expect(issued.view_qrcode?.expires_at, '二维码和结果凭证到期时间应一致').toBe(issued.result_token_expires_at)
    const lifetime = Date.parse(issued.result_token_expires_at) - Date.parse(result.submission.created_at)
    expect(Math.abs(lifetime - enhancements.viewQrcode.validity_days * 86400000),
      '二维码有效期应按 UI 保存天数计算，允许写入答卷和签发凭证的时间差').toBeLessThanOrEqual(5000)
    expect(issued.view_qrcode?.body, '查看二维码说明应与设置一致').toBe(enhancements.viewQrcode.body)
    const card = page.locator('[data-submission-view-card]')
    await expect(card, '结果页显示查看二维码卡片').toBeVisible()
    if (activityStats) {
      const title = enhancements.viewQrcode.title.replace('{{form_title}}', activityStats.title)
      expect(issued.view_qrcode?.title, '提交记录二维码标题应使用本次活动名称').toBe(title)
      await expect(card.locator('h3'), '提交记录二维码标题').toHaveText(title)
      await expect(card.locator('h3 + p'), '提交记录二维码说明').toHaveText(enhancements.viewQrcode.body)
    }
    const url = await decodeQrImage(card.locator('img'))
    requireExpect(url.origin, '二维码必须属于当前公开环境').toBe(origin)
    expect(url.searchParams.get('form_id'), '二维码绑定当前表单').toBe(formId)
    expect(url.searchParams.get('submission_id'), '二维码绑定当前答卷').toBe(submissionId)
    expect(url.searchParams.has('result_token'), '凭证不能出现在查询参数').toBe(false)
    requireExpect(new URLSearchParams(url.hash.slice(1)).get('result_token') === issued.result_token,
      '二维码 fragment 必须携带本次凭证').toBe(true)
    const viewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(card.locator('a[download]'), '手机结果页显示二维码下载入口').toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '手机结果页不横向溢出').toBe(true)
    await artifactWriter.writeFile('screenshots/submission-mobile-result.png', await page.screenshot({ fullPage: true,
      mask: [card.locator('img'), card.locator('a[download]')] }), { type: 'screenshot', mimeType: 'image/png' })
    if (viewport) await page.setViewportSize(viewport)
    // A new page models opening the scanned link, without injecting auth or
    // populating session storage. The renderer consumes its own URL credential.
    const scan = await page.context().newPage()
    observeUiReadiness(scan)
    await scan.goto(url.href, { waitUntil: 'domcontentloaded' })
    for (const text of Object.values(supplements).flat()) {
      await expect(scan.getByText(text, { exact: false }), '扫码查看应显示历史补充文字').toBeVisible()
    }
    expect(new URL(scan.url()).hash, '查看页应清除地址栏中的凭证').toBe('')
    await settle(scan)
    await scan.close()
    summary.checks.push('二维码解码、手机布局及扫码查看')
  }
  if (Number(enhancements.resultQuery?.enabled) === 1) {
    const query = await page.context().newPage()
    observeUiReadiness(query)
    const queryUrl = `${origin}/form/result-query/?form_id=${encodeURIComponent(formId)}`
    await query.goto(queryUrl, { waitUntil: 'domcontentloaded' })
    const inputs = query.locator('fieldset input:not([type="hidden"])')
    await requireExpect(inputs, '姓名邮箱查询应显示两个真实输入框').toHaveCount(2)
    const submit = async (name, email) => {
      await requireExpect(inputs, '每次查询前等待姓名邮箱条件加载').toHaveCount(2)
      const title = query.locator('fieldset [role="combobox"]')
      await requireExpect(title, '查询页应保留原表单启用的姓名称谓').toHaveCount(1)
      await clickWhenReady(title)
      await clickWhenReady(query.getByRole('option', { name: data.nameTitle, exact: true }))
      await inputs.nth(0).fill(name); await inputs.nth(1).fill(email)
      const pending = query.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname.endsWith(`/f/form/${formId}/result-query`))
        .then(async response => ({ response, body: await response.json() }))
      pending.catch(() => undefined)
      await clickWhenReady(query.locator('button[type="submit"]'))
      const { response, body } = await pending
      requireExpect(response.ok() && Number(body.code) === 0, '公开查询 UI 请求必须成功').toBe(true)
      return body.data
    }
    const matches = await submit(data.username, data.email)
    requireExpect(matches.list.map(row => row.submission_id), '精确条件应唯一查到本次公开提报').toEqual([submissionId])
    expect(matches.list[0].fields.map(field => field.item_key).sort(), '查询只返回 UI 配置的结果字段')
      .toEqual(enhancements.resultQuery.result_item_keys.slice().sort())
    expect(matches.list[0].result_token, '字段查询不得签发整份答卷凭证').toBeUndefined()
    for (const text of Object.values(supplements).flat()) {
      await expect(query.getByText(text, { exact: false }), '查询结果应展示补充文字').toBeVisible()
    }
    await artifactWriter.captureScreenshot(query, 'screenshots/submission-result-query.png', { fullPage: true })
    await settle(query)
    await query.goto(queryUrl, { waitUntil: 'domcontentloaded' })
    const mismatch = await submit(`${data.username}不匹配`, data.email)
    expect(mismatch.meta.total, '姓名和邮箱必须精确 AND 匹配').toBe(0)
    await settle(query)
    await query.close()
    summary.checks.push('公开姓名邮箱查询、字段范围及错配')
  }
  await artifactWriter.writeFile('submission-enhancements.json', JSON.stringify(summary, null, 2),
    { encoding: 'utf8', type: 'attachment', mimeType: 'application/json' })
  logger('success', '新增公开填写检查已在原填写步骤完成', { checks: summary.checks })
  return summary
}
