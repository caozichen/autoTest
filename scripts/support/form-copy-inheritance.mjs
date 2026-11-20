import { expect } from './recorded-expect.mjs'
import { expect as flowExpect } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'
import { navigateForm, openFormSettingsStep } from './form-navigation.mjs'

const CHOICE_TYPES = new Set(['radio', 'checkbox', 'select'])
const CANCEL = /^(取消|Cancel)$/i
const supplementConfig = item => ({ enabled: Number(item.common_config?.choice_supplement?.enabled ?? 2),
  option_values: item.common_config?.choice_supplement?.option_values ?? [] })

export function detailParts(body) {
  const data = body?.data ?? body ?? {}
  const items = data.items ?? data.form?.items ?? []
  return { form: data.form ?? data, items: Array.isArray(items) ? items : (items.draft ?? items.published ?? []) }
}

// The API may omit an untouched disabled section. Compare that with its explicit
// empty defaults, while retaining every configured value even when disabled.
export function inheritanceSettings(body) {
  const { form } = detailParts(body)
  const display = form.ext_config?.result_display
  const query = form.ext_config?.result_query
  const qr = form.notification_config?.submission_view_qrcode
  return {
    display: { enabled: Number(display?.enabled ?? 2), timings: display?.timings ?? [],
      formats: display?.formats ?? [], types: display?.types ?? [], collapsed: Number(display?.collapsed ?? 2) },
    query: { enabled: Number(query?.enabled ?? 2), method: query?.method || 'field',
      condition_item_keys: query?.condition_item_keys ?? [], result_item_keys: query?.result_item_keys ?? [],
      page_content: query?.page_content ?? '' },
    qr: { enabled: Number(qr?.enabled ?? 2), title: qr?.title ?? null, body: qr?.body ?? null,
      validity_days: qr?.validity_days == null ? null : Number(qr.validity_days) },
  }
}

export function assertCopiedConfiguration(sourceBody, copyBody, label = '复制表单') {
  expect(inheritanceSettings(copyBody), `${label}应继承结果展示、查询与二维码配置`).toEqual(inheritanceSettings(sourceBody))
  const sourceItems = detailParts(sourceBody).items.filter(item => CHOICE_TYPES.has(item.type_code))
  const copyItems = detailParts(copyBody).items.filter(item => CHOICE_TYPES.has(item.type_code))
  expect(copyItems.map(item => item.item_key), `${label}选择题身份与顺序应继承源表单`).toEqual(sourceItems.map(item => item.item_key))
  for (const source of sourceItems) {
    const copied = copyItems.find(item => item.item_key === source.item_key)
    flowExpect(copied, `${label}必须保留选择题 ${source.item_key}`).toBeTruthy()
    const sourceQuota = Number(source.common_config?.option_quota?.enabled ?? 2)
    expect(Number(copied.common_config?.option_quota?.enabled ?? 2), `${label}应保留选项名额开关`).toBe(sourceQuota)
    expect(supplementConfig(copied), `${label}应保留逐选项补充设置`).toEqual(supplementConfig(source))
    const sourceOptions = source.option?.choices ?? []
    const copiedOptions = copied.option?.choices ?? []
    expect(copiedOptions.map(({ value, name, quantity }) => ({ value, name, quantity })),
      `${label}应保留选项身份、名称、顺序和名额上限`).toEqual(sourceOptions.map(({ value, name, quantity }) => ({ value, name, quantity })))
    if (sourceQuota === 1) {
      for (const option of copiedOptions) {
        if (option.value === 'option_other') continue
        expect(Number.isInteger(Number(option.quantity)) && Number(option.quantity) >= 0,
          `${label}选项 ${option.value} 必须有有效名额上限`).toBe(true)
        expect(option.remaining_quantity != null, `${label}选项 ${option.value} 必须返回可验证的余量`).toBe(true)
        expect(Number(option.remaining_quantity), `${label}选项 ${option.value} 余量应从原上限开始，不继承已用量`)
          .toBe(Number(option.quantity))
      }
    }
  }
}

async function readDraft(page, apiBaseUrl, formId, authorization) {
  const url = new URL(`be/form/${encodeURIComponent(formId)}`, `${apiBaseUrl.replace(/\/+$/, '')}/`)
  url.searchParams.set('draft', '1')
  const result = await page.evaluate(async ({ url, authorization }) => {
    const response = await fetch(url, { headers: { Authorization: authorization } })
    return { ok: response.ok, body: await response.json() }
  }, { url: url.toString(), authorization })
  flowExpect(result.ok && Number(result.body?.code) === 0, '复制配置独立 GET 回读必须成功').toBe(true)
  return result.body
}

async function inspectChoiceEditors(page, items, label) {
  for (const item of items.filter(item => CHOICE_TYPES.has(item.type_code))) {
    if (!/^[a-zA-Z0-9_-]+$/.test(item.item_key)) throw new Error('选择题缺少可定位的稳定身份')
    const card = page.locator(`.form-field[data-field-key="${item.item_key}"]`)
    await flowExpect(card, `${label}设计器应显示选择题 ${item.label}`).toHaveCount(1)
    await clickWhenReady(card, { position: { x: 5, y: 5 } })
    const options = (item.option?.choices ?? []).filter(option => option.value !== 'option_other')
    const quotaInputs = card.locator('[data-option-quota-input]')
    if (Number(item.common_config?.option_quota?.enabled) === 1) {
      await expect(quotaInputs, `${label}每个普通选项应回显名额输入框`).toHaveCount(options.length)
      for (let index = 0; index < options.length; index += 1) {
        await expect(quotaInputs.nth(index), `${label}选项 ${options[index].name} 应回显原名额`).toHaveValue(String(options[index].quantity))
      }
    } else {
      await expect(quotaInputs, `${label}名额关闭时不应显示名额输入框`).toHaveCount(0)
    }
    if (item.type_code !== 'select') {
      const supplements = card.locator('[data-choice-supplement-option] [role="checkbox"]')
      const config = item.common_config?.choice_supplement
      await expect(supplements, `${label}应正确回显补充信息开关`).toHaveCount(Number(config?.enabled) === 1 ? options.length : 0)
      if (Number(config?.enabled) === 1) {
        for (let index = 0; index < options.length; index += 1) {
          await expect(supplements.nth(index), `${label}应保留 ${options[index].name} 的补充信息选择`)
            .toHaveAttribute('aria-checked', String((config.option_values ?? []).includes(options[index].value)))
        }
      }
    }
  }
}

function sectionFor(page, name) {
  return page.locator('section').filter({ has: page.getByRole('switch', { name }) }).last()
}

async function inspectSettings(page, body, label) {
  const settings = inheritanceSettings(body)
  const { items } = detailParts(body)
  const display = sectionFor(page, /^(结果自动显示|結果自動顯示)$/)
  await expect(display.getByRole('switch'), `${label}结果自动显示开关应继承`).toHaveAttribute('aria-checked', String(settings.display.enabled === 1))
  if (settings.display.enabled === 1) {
    await clickWhenReady(display.getByRole('button', { name: /^(编辑结果显示设置|編輯結果顯示設定)$/ }))
    const labels = { before: /^投票前$/, after: /^(投票后|投票後)$/, percentage: /^百分比$/, count: /^(票数|票數)$/,
      radio: /^(单项选择|單項選擇)$/, checkbox: /^(多项选择|多項選擇)$/, select: /^(下拉选择|下拉選擇)$/ }
    for (const [group, values] of Object.entries({ timings: ['before', 'after'], formats: ['percentage', 'count'], types: ['radio', 'checkbox', 'select'] })) {
      for (const value of values) await expect(display.getByRole('checkbox', { name: labels[value], exact: true }),
        `${label}结果显示 ${value} 应继承`).toHaveAttribute('aria-checked', String(settings.display[group].includes(value)))
    }
    if (settings.display.timings.includes('before')) await expect(display.getByRole('checkbox', { name: /^(默认展开|預設展開)$/ }),
      `${label}结果默认展开状态应继承`).toHaveAttribute('aria-checked', String(settings.display.collapsed === 2))
    await clickWhenReady(display.getByRole('button', { name: CANCEL }))
  }
  const query = sectionFor(page, /^(结果查询|結果查詢)$/)
  await expect(query.getByRole('switch'), `${label}结果查询开关应继承`).toHaveAttribute('aria-checked', String(settings.query.enabled === 1))
  if (settings.query.enabled === 1) {
    await clickWhenReady(query.getByRole('button', { name: /^(编辑结果查询|編輯結果查詢)$/ }))
    await expect(query.getByRole('radio', { name: settings.query.method === 'field' ? /^(字段查询|欄位查詢)$/ : /^(手机号验证码查询|手機號碼驗證碼查詢)$/ }),
      `${label}查询方式应继承`).toHaveAttribute('aria-checked', 'true')
    if (settings.query.method === 'field') {
      const conditions = query.locator('[aria-labelledby="result-query-conditions"]')
      for (const item of items.filter(item => !item.group_code && ['username', 'email', 'mobile', 'id_card'].includes(item.type_code))) {
        await expect(conditions.getByRole('checkbox', { name: item.label || item.item_key, exact: true }),
          `${label}查询条件 ${item.label} 应继承`).toHaveAttribute('aria-checked', String(settings.query.condition_item_keys.includes(item.item_key)))
      }
    }
    const removeButtons = query.getByRole('button', { name: /^(移除|Remove)/ })
    await expect(removeButtons, `${label}查询展示字段数量应继承`).toHaveCount(settings.query.result_item_keys.length)
    for (const key of settings.query.result_item_keys) {
      const item = items.find(item => item.item_key === key)
      flowExpect(item, `${label}查询结果字段必须存在于复制表单`).toBeTruthy()
      const parent = items.find(parent => parent.item_key === item.group_code)
      const text = parent ? `${parent.label} / ${item.label}` : (item.label || item.item_key)
      await expect(query.getByRole('button', { name: `移除${text}`, exact: true }), `${label}应回显查询字段 ${text}`).toBeVisible()
    }
    const editor = query.locator('.ProseMirror[contenteditable="true"]')
    // Compare visible text parsed by the browser rather than HTML serialization.
    const text = await page.evaluate(html => { const element = document.createElement('div'); element.innerHTML = html; return element.textContent ?? '' }, settings.query.page_content)
    await expect(editor, `${label}查询页面正文应继承`).toHaveText(text)
    await clickWhenReady(query.getByRole('button', { name: CANCEL }))
  }
  const qr = sectionFor(page, /^(提交记录二维码|提交記錄二維碼)$/)
  await expect(qr.getByRole('switch'), `${label}查看二维码开关应继承`).toHaveAttribute('aria-checked', String(settings.qr.enabled === 1))
  if (settings.qr.enabled === 1) {
    await clickWhenReady(qr.getByRole('button', { name: /^(编辑提交记录二维码|編輯提交記錄二維碼)$/ }))
    await expect(qr.locator('#submission-view-title'), `${label}二维码标题应继承`).toHaveValue(settings.qr.title ?? '')
    await expect(qr.locator('#submission-view-body'), `${label}二维码说明应继承`).toHaveValue(settings.qr.body ?? '')
    await expect(qr.locator('#submission-view-days'), `${label}二维码有效期应继承`).toHaveValue(String(settings.qr.validity_days ?? ''))
    await clickWhenReady(qr.getByRole('button', { name: CANCEL }))
  }
}

/** Called on the existing UI-created copy. Only GET is used for independent readback. */
export async function inspectCopiedForm({ page, apiBaseUrl, authorization, formId, sourceDetail, logger = () => {}, label = '复制表单' }) {
  const copy = await readDraft(page, apiBaseUrl, formId, authorization)
  assertCopiedConfiguration(sourceDetail, copy, label)
  await inspectChoiceEditors(page, detailParts(copy).items, label)
  await openFormSettingsStep(page, 'message', { formId, logger, label: `${label}检查消息设置回显` })
  await inspectSettings(page, copy, label)
  // Reading editors and cancelling must not mutate the inherited configuration.
  assertCopiedConfiguration(sourceDetail, await readDraft(page, apiBaseUrl, formId, authorization), `${label}界面检查后`)
  await navigateForm(page, { formId, logger, label: `${label}返回设计器`,
    action: options => clickWhenReady(page.locator('.form-activity-step-nav a[href*="/form-activity/designer"]'), options),
    arrived: () => { const url = new URL(page.url()); return url.pathname === '/form-activity/designer' && url.searchParams.get('id') === formId },
  })
  logger('success', `${label}已通过原有 UI 流程核验配置继承和独立名额`, { formId })
  return copy
}
