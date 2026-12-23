import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'
import { OPTION_SCORES } from './form-scoring.mjs'

const CHOICE_TYPES = ['radio', 'checkbox', 'select']
const OPTION_QUANTITY = 9
const CONFIRM = /^(确认|確認|确定|確定|Confirm)$/i
const RESULT_QUERY = /^(结果查询|結果查詢|Result lookup)$/i
const RESULT_QUERY_UNAVAILABLE = /^(?:当前机构未开通|當前機構未開通|目前機構未開通)\s*[「『“]?\s*(?:表单结果查询|表單結果查詢)\s*[（(]\s*(?:短信|簡訊|短訊)\s*[）)]\s*[」』”]?[。.！!]?$/

function rootItem(items, type) {
  const matches = items.filter(item => item.type_code === type && !item.group_code && item.item_kind !== 'system')
  flowExpect(matches, `增强设置需要唯一根级 ${type} 题`).toHaveLength(1)
  return matches[0]
}

async function setChecked(control, enabled, label) {
  await flowExpect(control, `${label}控件必须唯一`).toHaveCount(1)
  await flowExpect(control, `${label}控件必须可用`).toBeEnabled()
  const checked = () => control.evaluate(element => element.getAttribute('aria-checked') === 'true'
    || element.getAttribute('data-state') === 'checked')
  if (await checked() !== enabled) await clickWhenReady(control)
  await flowExpect.poll(checked, { message: `${label}状态应保存到编辑器` }).toBe(enabled)
}

// These are normal designer interactions. Saving remains part of the existing
// single draft save, so there is no second form or hidden API mutation.
export async function configureDesignerChoices({ page, ensurePropertySwitchChecked, logger }) {
  for (const [type, count] of [['radio', 2], ['checkbox', 3], ['select', 2]]) {
    const card = page.locator(`.form-field[data-component-type="${type}"][data-container-path=""]`)
    // Image-choice controls stop click propagation; select the field shell.
    await clickWhenReady(card, { position: { x: 5, y: 5 } })
    await ensurePropertySwitchChecked(page, /选项数量上限|選項數量上限|Option quantity limit/, `${type}选项数量上限`)
    const limits = card.locator('[data-option-quota-input]')
    await flowExpect(limits, `${type}普通选项均显示数量设置`).toHaveCount(count)
    for (const limit of await limits.all()) {
      await limit.fill(String(OPTION_QUANTITY))
      await limit.blur()
      await expect(limit, '选项数量应回显 9').toHaveValue(String(OPTION_QUANTITY))
    }
    if (type !== 'select') {
      await ensurePropertySwitchChecked(page, /允许补充信息|允許補充資料|Allow supplemental information/, `${type}允许补充信息`)
      const supplements = card.locator('[data-choice-supplement-option] [role="checkbox"]')
      await flowExpect(supplements, `${type}普通选项均可单独开启补充信息`).toHaveCount(count)
      for (const control of await supplements.all()) await setChecked(control, true, `${type}选项补充信息`)
    }
    const toggle = page.locator('.fb-edit-aside').getByRole('switch', { name: /启用分数赋值|啟用分數賦值|Enable option scoring/ })
    const dialog = page.getByRole('dialog', { name: /设置选项分数|設定選項分數|Set option scores/ })
    if (await toggle.getAttribute('aria-checked') === 'true') {
      await clickWhenReady(page.locator('[data-option-score-settings]'))
    } else {
      await clickWhenReady(toggle)
    }
    const inputs = dialog.locator('tbody input')
    await flowExpect(inputs, '计分弹窗只列出普通选项').toHaveCount(count)
    for (const [index, score] of OPTION_SCORES[type].entries()) {
      await inputs.nth(index).fill(score)
      await inputs.nth(index).blur()
    }
    await clickWhenReady(dialog.getByRole('button', { name: /^(保存|儲存|Save)$/ }))
    await flowExpect(dialog, '确认计分配置后弹窗关闭').toBeHidden()
    const triggers = card.locator('[data-option-score-trigger]')
    await flowExpect(triggers, '画布仅为普通选项显示分值入口').toHaveCount(count)
    for (const [index, score] of OPTION_SCORES[type].entries()) {
      await expect(triggers.nth(index), '画布应显示已保存的两位小数').toContainText(score)
    }
    await clickWhenReady(triggers.nth(1))
    const target = dialog.locator('[data-option-score-value] input').nth(1)
    await flowExpect(target, '从第二个选项进入应聚焦对应的分值输入框').toBeFocused()
    await target.fill('')
    await clickWhenReady(dialog.getByRole('button', { name: /^(保存|儲存|Save)$/ }))
    await flowExpect(target, '无效分数应定位到当前选项').toHaveAttribute('aria-invalid', 'true')
    await clickWhenReady(dialog.getByRole('button', { name: /^(取消|Cancel)$/i }))
    await expect(triggers.nth(1), '取消无效编辑应保留原分数').toContainText(OPTION_SCORES[type][1])
  }
  logger('success', '原有三类选择题已通过 UI 设置普通选项名额 9，单选及多选全部启用补充信息')
}

export function createChoiceEnhancementContract(items) {
  return CHOICE_TYPES.map(type => {
    const item = rootItem(items, type)
    const choices = (item.option?.choices ?? []).filter(choice => !['-1', 'option_other'].includes(String(choice.value)))
    const expectedCount = type === 'checkbox' ? 3 : 2
    flowExpect(choices, `${type}保存的普通选项数量`).toHaveLength(expectedCount)
    flowExpect(item.common_config?.option_value?.enabled, `${type}分数赋值开关`).toBe(1)
    choices.forEach((choice, index) => {
      flowExpect(String(choice.assigned_value), `${type}普通选项必须提交有效分数`).toMatch(/^-?\d+(?:\.\d{1,2})?$/)
      flowExpect(Number(choice.assigned_value), `${type}分值应与界面设置一致`).toBe(Number(OPTION_SCORES[type][index]))
    })
    flowExpect(Number(item.common_config?.option_quota?.enabled), `${type}名额开关必须保存`).toBe(1)
    for (const choice of choices) flowExpect(Number(choice.quantity), `${type}每项上限必须保存为 9`).toBe(OPTION_QUANTITY)
    const supplementValues = type === 'select' ? [] : choices.map(choice => choice.value)
    if (type !== 'select') {
      flowExpect(Number(item.common_config?.choice_supplement?.enabled), `${type}补充开关必须保存`).toBe(1)
      flowExpect(item.common_config?.choice_supplement?.option_values?.slice().sort(), `${type}每个普通选项允许补充`)
        .toEqual(supplementValues.slice().sort())
    }
    return { itemKey: item.item_key, type,
      choices: choices.map((choice, index) => ({ value: choice.value, quantity: OPTION_QUANTITY, assignedScore: OPTION_SCORES[type][index] })), supplementValues }
  })
}

export function assertChoiceEnhancementPersistence(items, choices, label = '选择题增强配置回读') {
  for (const configured of choices) {
    const item = items.find(candidate => candidate.item_key === configured.itemKey)
    flowExpect(item?.type_code, `${label}题目身份必须保持`).toBe(configured.type)
    expect(Number(item.common_config?.option_quota?.enabled), `${label}名额开关`).toBe(1)
    expect((item.option?.choices ?? []).filter(choice => !['-1', 'option_other'].includes(String(choice.value)))
      .map(choice => ({ value: choice.value, quantity: Number(choice.quantity) })), `${label}选项身份、顺序和上限`)
      .toEqual(configured.choices.map(({ value, quantity }) => ({ value, quantity })))
    if (configured.choices.some(choice => choice.assignedScore !== undefined)) {
      expect(item.common_config?.option_value?.enabled, `${label}分数赋值开关`).toBe(1)
      const ordinary = item.option.choices.filter(choice => !['-1', 'option_other'].includes(String(choice.value)))
      expect(ordinary.map(choice => String(choice.assigned_value)), `${label}选项分数必须归一为两位小数`)
        .toEqual(configured.choices.map(choice => choice.assignedScore))
    }
    if (configured.type !== 'select') {
      expect(Number(item.common_config?.choice_supplement?.enabled), `${label}补充开关`).toBe(1)
      expect(item.common_config?.choice_supplement?.option_values?.slice().sort(), `${label}逐选项补充配置`)
        .toEqual(configured.supplementValues.slice().sort())
    }
  }
}

export function assertEnhancedSettingsPersistence(form, enhancements, label = '增强设置独立回读') {
  for (const [key, actual] of [
    ['resultDisplay', form?.ext_config?.result_display],
    ['viewQrcode', form?.notification_config?.submission_view_qrcode],
  ]) expect(actual, `${label} ${key}`).toEqual(enhancements[key])
  if (!enhancements.resultQuerySkipReason) {
    expect(form?.ext_config?.result_query, `${label} resultQuery`).toEqual(enhancements.resultQuery)
  }
}

function sectionFor(page, title) {
  return page.locator('section').filter({ has: page.getByRole('switch', { name: title }) }).last()
}

export async function waitForResultQueryAccess(section) {
  const toggle = section.getByRole('switch', { name: RESULT_QUERY })
  const notice = section.getByText(RESULT_QUERY_UNAVAILABLE)
  let access
  await flowExpect.poll(async () => {
    access = undefined
    if (!await toggle.isVisible()) return false
    if (await toggle.isEnabled()) access = { enabled: true }
    else if (await notice.isVisible()) access = { enabled: false, reason: (await notice.innerText()).trim() }
    return Boolean(access)
  }, { message: '结果查询开关应可用，或在禁用时明确提示机构未开通表单结果查询（短信）' }).toBe(true)
  return access
}

async function editSection(page, title, editLabel) {
  const section = sectionFor(page, title)
  const toggle = section.getByRole('switch', { name: title })
  const wasEnabled = await toggle.getAttribute('aria-checked') === 'true'
    || await toggle.getAttribute('data-state') === 'checked'
  await setChecked(toggle, true, String(title))
  if (wasEnabled) await clickWhenReady(section.getByRole('button', { name: editLabel }))
  return section
}

async function saveSection({ page, formId, inspectBusinessResponse }, section, label, button = CONFIRM) {
  const pending = page.waitForResponse(response => response.request().method() === 'PUT'
    && new URL(response.url()).pathname.endsWith(`/be/form/${formId}/config`), { timeout: scaleTimeout(45_000) })
  pending.catch(() => undefined)
  await clickWhenReady(section.getByRole('button', { name: button }))
  const response = await pending
  const outcome = await inspectBusinessResponse(response, label)
  flowExpect(outcome.succeeded, `${label}必须成功才能继续`).toBe(true)
  await waitForUiReady(page)
  return response.request().postDataJSON()
}

async function configureResultQuery(args) {
  const { page, items, readForm, logger } = args
  const access = await waitForResultQueryAccess(sectionFor(page, RESULT_QUERY))
  if (!access.enabled) {
    logger('warning', '结果查询未覆盖，继续配置提交记录二维码', { reason: access.reason })
    return { resultQuerySkipReason: access.reason }
  }
  const query = await editSection(page, RESULT_QUERY, /^(编辑结果查询|編輯結果查詢|Edit result lookup)$/i)
  await setChecked(query.getByRole('radio', { name: /^(字段查询|欄位查詢|Search by fields)$/i }), true, '字段查询方式')
  const conditionItems = ['username', 'email'].map(type => rootItem(items, type))
  const resultItems = ['radio', 'checkbox'].map(type => rootItem(items, type))
  const conditions = query.getByRole('group', { name: /^(查询条件|查詢條件|Search criteria)$/i })
  for (const condition of conditionItems) {
    await setChecked(conditions.getByRole('checkbox', { name: condition.label, exact: true }), true, `${condition.label}查询条件`)
  }
  await clickWhenReady(query.getByRole('button', { name: /^(展示查询结果|展示查詢結果|Result fields)$/i }))
  const picker = page.locator('[data-fb-renderer-portal][data-state="open"]')
    .filter({ has: page.getByRole('checkbox', { name: resultItems[0].label, exact: true }) }).last()
  for (const item of resultItems) await setChecked(picker.getByRole('checkbox', { name: item.label, exact: true }), true, `${item.label}查询结果`)
  await page.keyboard.press('Escape')
  const body = '请输入本次填报的姓名和邮箱，查询已提交的选择题结果。'
  await query.locator('.ProseMirror[contenteditable="true"]').fill(body)
  const queryPayload = await saveSection(args, query, '保存结果查询')
  const resultQuery = queryPayload.ext_config?.result_query
  flowExpect(resultQuery, 'UI 查询配置必须包含姓名及邮箱条件、单选及多选结果').toEqual({ enabled: 1, method: 'field',
    condition_item_keys: conditionItems.map(item => item.item_key), result_item_keys: resultItems.map(item => item.item_key),
    page_content: `<p>${body}</p>` })
  expect((await readForm()).ext_config?.result_query, '结果查询保存后独立回读').toEqual(resultQuery)
  return { resultQuery }
}

export async function configureEnhancedMessageSettings(args) {
  const { page, choices, readForm, logger } = args
  const display = await editSection(page, /^(结果自动显示|結果自動顯示|Automatic results)$/i, /^(编辑结果显示设置|編輯結果顯示設定|Edit result display settings)$/i)
  for (const name of [/^(投票前|Before voting)$/i, /^(投票后|投票後|After voting)$/i, /^(百分比|Percentage)$/i, /^(票数|票數|Votes)$/i,
    /^(单项选择|單項選擇|Single choice)$/i, /^(多项选择|多項選擇|Multiple choice)$/i, /^(下拉选择|下拉選擇|Dropdown)$/i, /^(默认展开|預設展開|Expanded by default)$/i]) {
    await setChecked(display.getByRole('checkbox', { name }), true, String(name))
  }
  const displayPayload = await saveSection(args, display, '保存结果自动显示')
  const resultDisplay = { enabled: 1, timings: ['before', 'after'], formats: ['percentage', 'count'],
    types: CHOICE_TYPES, collapsed: 2 }
  flowExpect(displayPayload.ext_config?.result_display, 'UI 保存参数必须包含完整结果展示设置').toEqual(resultDisplay)
  expect((await readForm()).ext_config?.result_display, '结果展示保存后独立回读').toEqual(resultDisplay)

  const querySettings = await configureResultQuery(args)
  const qr = await editSection(page, /^(提交记录二维码|提交記錄二維碼|填报查看凭证|填報查看憑證|Submission QR code)$/i,
    /^(编辑提交记录二维码|編輯提交記錄二維碼|编辑填报查看凭证|編輯填報查看憑證|Edit submission QR code)$/i)
  const viewQrcode = { enabled: 1, title: '{{form_title}}－填报凭证', body: '请保存二维码，在三天内查看本次填报详情。', validity_days: 3 }
  await qr.locator('#submission-view-title').fill(viewQrcode.title)
  await qr.locator('#submission-view-body').fill(viewQrcode.body)
  await qr.locator('#submission-view-days').fill('3')
  const qrPayload = await saveSection(args, qr, '保存提交记录二维码', /^(保存设置|儲存設定|Save settings)$/i)
  flowExpect(qrPayload.notification_config?.submission_view_qrcode, 'UI 保存二维码三天有效期及自定义文案').toEqual(viewQrcode)
  const enhancements = { resultDisplay, ...querySettings, viewQrcode, choices }
  assertEnhancedSettingsPersistence(await readForm(), enhancements)
  logger('success', querySettings.resultQuerySkipReason
    ? '结果展示和三天二维码已保存并独立回读'
    : '结果展示、姓名邮箱查询和三天二维码已在原表单设置页保存并独立回读')
  return enhancements
}
