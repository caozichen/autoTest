import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'
import { openFormSettingsMenu, openFormSettingsStep, reloadSavedFormPage } from './form-navigation.mjs'

const CONFIRM = /^(确认|確認|Confirm)$/i
const CATEGORY = /^(设置分类|設定分類|Set category)(?:[:：].*)?$/i
const TAG = /^(设置标签|設定標籤|Set tag)(?:[:：].*)?$/i
const BEHAVIOR = /^(按行为设定|按行為設定|Set by behavior)$/i
const SUBMITTED = /^(提交成功|Submitted successfully|Submitted Success|Submission successful)$/i

function waitForResponse(page, method, path, payloadPredicate = () => true) {
  return page.waitForResponse(response => {
    const request = response.request()
    if (request.method() !== method || !new URL(response.url()).pathname.endsWith(path)) return false
    return payloadPredicate(request.postDataJSON())
  }, { timeout: scaleTimeout(45_000) })
}

async function successfulBody(response, label) {
  const body = await response.json()
  expect(response.ok(), `${label} HTTP 响应应成功`).toBe(true)
  expect(Number(body?.code), `${label}业务响应 code 应为 0`).toBe(0)
  if (!response.ok() || Number(body?.code) !== 0) throw new Error(`${label}失败，不能继续配置`)
  return body
}

function metadataOptions(body) {
  const candidates = [body, body?.list, body?.data, body?.data?.list, body?.data?.data?.list]
  const rows = candidates.find(Array.isArray) ?? []
  return rows.flatMap(row => {
    const id = row?.id ?? row?.value ?? row?.key ?? row?.code
    const name = row?.title ?? row?.label ?? row?.name
    return id == null || name == null || !String(name).trim()
      ? [] : [{ id: String(id), name: String(name) }]
  })
}

async function savedConfig(page, formId, action, key, label) {
  const [response] = await Promise.all([
    waitForResponse(page, 'PUT', `/be/form/${formId}/config`, payload => (
      key === 'channel' ? Array.isArray(payload?.share_config?.channel)
        : payload?.submitted_config?.[key] != null
    )),
    action(),
  ])
  await successfulBody(response, label)
  await waitForUiReady(page)
  const payload = response.request().postDataJSON()
  return structuredClone(key === 'channel' ? payload.share_config.channel : payload.submitted_config[key])
}

async function reloadDetail(page, formId, label) {
  const [response] = await Promise.all([
    waitForResponse(page, 'GET', `/be/form/${formId}`),
    reloadSavedFormPage(page, { label }),
  ])
  const body = await successfulBody(response, label)
  await waitForUiReady(page)
  return body?.data?.form ?? body?.data?.data?.form ?? body?.data
}

async function checked(control) {
  return await control.getAttribute('aria-checked') === 'true'
    || await control.getAttribute('data-state') === 'checked'
}

export async function checkCategorySearch(panel, options, label) {
  const input = panel.locator('input.fb-runtime-select-search-input')
  await flowExpect(input, `${label}下拉应提供搜索输入框`).toBeVisible()
  await flowExpect(input, `${label}重新打开后应清空上次搜索`).toHaveValue('')
  const rows = panel.locator('[role="option"], label:has([role="checkbox"])')
  const names = options.map(option => option.name)
  await expect(rows, `${label}初始列表应与接口顺序一致`).toHaveText(names)
  const query = names[0].trim()
  await input.fill(query)
  const matches = names.filter(name => name.toLowerCase().includes(query.toLowerCase()))
  await expect(rows, `${label}搜索应仅保留匹配项`).toHaveText(matches)
  let missing = 'autotest-no-match'
  while (names.some(name => name.toLowerCase().includes(missing))) missing += 'x'
  await input.fill(missing)
  await expect(rows, `${label}无匹配时应清空选项`).toHaveCount(0)
  await expect(panel.getByText(/^(暂无匹配项|暫無匹配項|No matching items)$/i), `${label}应显示无结果提示`).toBeVisible()
  await clickWhenReady(panel.locator('button.fb-runtime-select-search-clear'))
  await flowExpect(input, `${label}清空按钮应清除关键词`).toHaveValue('')
  await expect(rows, `${label}清空后应恢复全部选项`).toHaveText(names)
  await input.fill(query)
  await flowExpect(rows.first(), `${label}选择前应保留匹配项`).toHaveText(names[0])
}

async function selectFirstCheckboxOption(page, trigger, options, label) {
  const selected = options[0]
  await clickWhenReady(trigger)
  const popoverId = await trigger.getAttribute('aria-controls')
  flowExpect(popoverId, `${label}按钮应关联多选浮层`).toBeTruthy()
  const popover = page.locator(`[id=${JSON.stringify(popoverId)}][role="dialog"]`)
  await flowExpect(popover, `${label}多选浮层应可见`).toBeVisible()
  await checkCategorySearch(popover, options, label)
  const firstLabel = popover.locator('label').first()
  await expect(firstLabel, `${label}首项应匹配接口返回的第一个${label}`).toHaveText(selected.name)
  const checkbox = firstLabel.getByRole('checkbox')
  if (!await checked(checkbox)) await clickWhenReady(checkbox)
  await expect(checkbox, `应选中第一个${label}`).toBeChecked()
  await clickWhenReady(popover.getByRole('button', { name: /^(完成|完成选择|完成選擇|Done)$/i }))
  await expect(trigger, `${label}按钮应回显第一个${label}`).toContainText(selected.name)
  await clickWhenReady(trigger)
  await flowExpect(popover.locator('input.fb-runtime-select-search-input'), `${label}重开应重置搜索`).toHaveValue('')
  await expect(popover.locator('label'), `${label}重开应恢复全部选项`).toHaveCount(options.length)
  await expect(checkbox, `${label}搜索重置后应保留已选项`).toBeChecked()
  await clickWhenReady(popover.getByRole('button', { name: /^(完成|完成选择|完成選擇|Done)$/i }))
}

export function assertClassificationTagOptionsAvailable(selectedCategory, selectedTag) {
  expect(Boolean(selectedCategory || selectedTag), '分类与标签至少应有一个可选项；都没有时跳过本项并保留失败断言').toBe(true)
  return true
}

export function assertShareChannelPersistence(persisted, submitted) {
  // IDs and server metadata are read-only. iframe is writable in 1112, but
  // older deployments omit it from the save request altogether.
  expect(Array.isArray(persisted), '分享渠道回读必须返回数组').toBe(true)
  flowExpect(Array.isArray(submitted), '分享渠道比较必须有真实保存请求').toBe(true)
  const project = (channel, reference) => Object.fromEntries(
    ['code', 'title', 'link', 'short_link', 'iframe']
      .filter(key => key !== 'iframe' || Object.hasOwn(reference ?? {}, key))
      .map(key => [key, channel?.[key]]),
  )
  expect(persisted?.map((channel, index) => project(channel, submitted[index])),
    '分享渠道刷新回读的所有可编辑参数应与保存请求一致')
    .toEqual(submitted.map(channel => project(channel, channel)))
}

/** Configure one submit-success behavior rule, retaining the server's exact ID representation. */
export async function configureFormClassificationTags({
  page, formId, logger = () => {}, assertOptionsAvailable = assertClassificationTagOptionsAvailable,
}) {
  logger('info', '进入分类与标签，读取当前环境可选分类和标签')
  const control = page.getByRole('switch', { name: /^(启用分类标签设定|啟用分類標籤設定|Enable category and tag settings)$/i })
  const [categoryResponse, tagResponse] = await Promise.all([
    waitForResponse(page, 'GET', '/be/form/contact/category'),
    waitForResponse(page, 'GET', '/be/form/contact/tag'),
    openFormSettingsMenu(page, 'category', { ready: control, formId, logger, label: '打开分类与标签设定' }),
  ])
  const categories = metadataOptions(await successfulBody(categoryResponse, '读取联系人分类'))
  const tags = metadataOptions(await successfulBody(tagResponse, '读取联系人标签'))
  await waitForUiReady(page)
  await flowExpect(control, '分类标签设定开关应可见').toBeVisible()
  const selectedCategory = categories[0] ?? null
  const selectedTag = tags[0] ?? null
  const availabilityAsserted = assertOptionsAvailable(selectedCategory, selectedTag)
  if (!selectedCategory && !selectedTag) {
    if (availabilityAsserted) logger('warning', '分类和标签均无可选项，跳过本项；本次运行保留失败断言')
    else logger('info', '分类和标签均无可选项，跳过本项')
    return { enabled: await checked(control), trigger: 'submitted_success', categories: [], tags: [], skipped: true, reason: 'no-category-or-tag' }
  }
  if (!selectedCategory) logger('info', '当前环境没有分类，仅设置第一个标签')
  if (!selectedTag) logger('info', '当前环境没有标签，仅设置第一个分类')
  if (!await checked(control)) {
    const enabled = await savedConfig(page, formId, () => clickWhenReady(control), 'category_and_tag', '开启分类标签设定')
    expect(Number(enabled.enabled), '分类标签设定开启请求应为 enabled=1').toBe(1)
  }
  await flowExpect.poll(() => checked(control), { message: '分类标签设定开关必须开启' }).toBe(true)
  await clickWhenReady(page.getByRole('button', { name: BEHAVIOR }))
  const behaviorSection = page.locator('section').filter({
    has: page.getByRole('button', { name: /^(按行为设定说明|按行為設定說明|Set by behavior help)$/i }),
  }).last()
  await flowExpect(behaviorSection, '按行为设定编辑区应唯一可见').toHaveCount(1)
  const rows = page.locator('[id^="category-tag-behavior-row-"]')
  const previousCount = await rows.count()
  await clickWhenReady(behaviorSection.getByRole('button', { name: /^\+?\s*(添加|新增|继续添加|繼續添加|Add|Add more)$/i }))
  await flowExpect(rows, '应新增一条按行为设定规则').toHaveCount(previousCount + 1)
  const row = rows.last()
  await clickWhenReady(row.getByRole('combobox').first())
  const submitted = page.getByRole('option', { name: SUBMITTED })
  const submittedLabel = (await submitted.innerText()).trim()
  await clickWhenReady(submitted)
  await expect(row.getByRole('combobox').first(), '分类标签规则的用户行为应为提交成功').toHaveText(submittedLabel)

  if (selectedCategory) {
    const combobox = row.getByRole('combobox', { name: CATEGORY })
    const button = row.getByRole('button', { name: CATEGORY })
    const categoryControl = combobox.or(button).filter({ visible: true })
    await flowExpect(categoryControl, '分类选择控件应唯一可见').toHaveCount(1)
    if (await button.isVisible()) {
      await selectFirstCheckboxOption(page, button, categories, '分类')
    } else {
      await clickWhenReady(combobox)
      const panel = page.getByRole('listbox').filter({ visible: true })
      await checkCategorySearch(panel, categories, '分类')
      const option = panel.getByRole('option').first()
      await expect(option, '分类下拉首项应匹配接口返回的第一个分类').toHaveText(selectedCategory.name)
      await clickWhenReady(option)
      await expect(combobox, '应选中第一个分类').toHaveText(selectedCategory.name)
      await clickWhenReady(combobox)
      await flowExpect(panel.locator('input.fb-runtime-select-search-input'), '分类重开应重置搜索').toHaveValue('')
      await expect(panel.getByRole('option'), '分类重开应恢复全部选项').toHaveCount(categories.length)
      await clickWhenReady(option)
    }
  }
  if (selectedTag) {
    await selectFirstCheckboxOption(page, row.getByRole('button', { name: TAG }), tags, '标签')
  }

  const savedParameters = await savedConfig(page, formId,
    () => clickWhenReady(page.getByRole('button', { name: CONFIRM })),
    'category_and_tag', '保存分类与标签行为规则')
  const rule = savedParameters.user_behavior?.at(-1)
  expect(Number(savedParameters.enabled), '分类与标签保存请求应保持开启').toBe(1)
  expect(rule?.action, '分类与标签保存参数应为提交成功行为 submitted_success').toBe('submitted_success')
  expect((rule?.category ?? []).map(String), '分类与标签保存参数应记录第一个分类 ID').toEqual(selectedCategory ? [selectedCategory.id] : [])
  expect((rule?.tag ?? []).map(String), '分类与标签保存参数应记录第一个标签 ID').toEqual(selectedTag ? [selectedTag.id] : [])
  const detail = await reloadDetail(page, formId, '刷新回读分类与标签配置')
  const persisted = detail?.submitted_config?.category_and_tag
  expect(persisted, '分类与标签刷新回读应与实际保存参数一致').toEqual(savedParameters)
  await expect(control, '刷新后分类与标签应保持开启').toBeChecked()
  const summary = page.locator('section').filter({ has: page.getByRole('button', { name: BEHAVIOR }) }).last()
  await expect(summary, '刷新后行为规则应回显提交成功').toContainText(submittedLabel)
  if (selectedCategory) await expect(summary, '刷新后行为规则应回显选中的分类名称').toContainText(selectedCategory.name)
  if (selectedTag) await expect(summary, '刷新后行为规则应回显选中的标签名称').toContainText(selectedTag.name)
  logger('success', '分类与标签已保存并通过刷新回读', { categories: selectedCategory ? [selectedCategory] : [], tags: selectedTag ? [selectedTag] : [] })
  return { enabled: true, trigger: rule?.action, categories: selectedCategory ? [selectedCategory] : [], tags: selectedTag ? [selectedTag] : [], savedParameters: persisted, skipped: false }
}

/** Return the independently persisted channel for the public filling workflow. */
export async function createFormShareChannel({ page, formId, channelName, logger = () => {} }) {
  flowExpect(String(channelName ?? '').trim(), '新建分享渠道需要本次运行的渠道名称').not.toBe('')
  const cards = page.locator('.share-link-channel-card')
  await openFormSettingsStep(page, 'share', { ready: cards.first(), formId, logger, label: '进入分享与传播' })
  await flowExpect(cards.first(), '分享页必须至少显示默认渠道').toBeVisible()
  await waitForUiReady(page)
  const previousCount = await cards.count()
  logger('info', '创建本次自动化测试专用分享渠道')
  await clickWhenReady(page.getByRole('button', { name: /^(创建分享渠道|建立分享渠道|Create share channel)$/i }))
  await flowExpect(cards, '分享页应新增一个渠道卡片').toHaveCount(previousCount + 1)
  await cards.last().getByPlaceholder(/^(渠道名称|渠道名稱|Channel name)$/i).fill(channelName)
  const shareSection = page.locator('section').filter({ has: page.locator('.share-link-add-button') }).last()
  const confirm = shareSection.getByRole('button', { name: CONFIRM })
  await flowExpect(confirm, '分享渠道短链生成完成后才可确认').toBeEnabled({ timeout: scaleTimeout(45_000) })
  const savedChannels = await savedConfig(page, formId, () => clickWhenReady(confirm), 'channel', '保存新建分享渠道')
  expect(savedChannels.length, '分享渠道保存请求应新增恰好一个渠道').toBe(previousCount + 1)
  const channel = savedChannels.at(-1)
  expect(channel?.title, '新建分享渠道保存名称应匹配本次测试').toBe(channelName)
  expect(channel?.code, '新建分享渠道应具有非空标识').toMatch(/\S+/)
  expect(channel?.link, '新建分享渠道应具有长链').toMatch(/^https?:\/\//)
  expect(channel?.short_link, '新建分享渠道应具有短链').toMatch(/^https?:\/\//)
  const detail = await reloadDetail(page, formId, '刷新回读新建分享渠道')
  const persisted = detail?.share_config?.channel
  assertShareChannelPersistence(persisted, savedChannels)
  const storedChannel = persisted?.find(item => item.code === channel?.code)
  expect(String(storedChannel?.id ?? ''), '新建分享渠道回读应具有服务器分配的 ID').not.toBe('')
  expect(Number(storedChannel?.enabled), '新建分享渠道回读应为启用状态').toBe(1)
  await expect(cards, '刷新后新建分享渠道应保留').toHaveCount(previousCount + 1)
  await expect(cards.last().locator('.share-link-title-display'), '刷新后应回显本次分享渠道名称').toContainText(channelName)
  logger('success', '新建分享渠道已保存，并通过配置与页面刷新回读')
  return structuredClone(storedChannel)
}
