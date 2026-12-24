import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'
import { createFormSettingsContent } from './form-settings-content.mjs'
import { configureFormClassificationTags, createFormShareChannel } from './form-settings-channels.mjs'
import { configureManagerNotification, configureAutomationNotification, assertPublishedNotification, assertNotificationPersistence } from './form-settings-notifications.mjs'
import { withAgreementLocaleCompatibility } from './form-agreement-locale.mjs'
import { openFormSettingsMenu, openFormSettingsStep, reloadSavedFormPage } from './form-navigation.mjs'
import { configureEnhancedMessageSettings, assertEnhancedSettingsPersistence } from './form-enhanced-settings.mjs'
import { warnFixedCopy } from './admin-locale.mjs'
import { configureSignatoryList, configureSystemFeedback, assertSignatoryAndFeedbackSettings } from './form-signatory-settings.mjs'

const CONFIRM = /^(确认|確定|確認|确定|Confirm)$/i

async function setSwitch(control, enabled, label) {
  await flowExpect(control, `${label}开关应唯一存在`).toHaveCount(1)
  await flowExpect(control, `${label}开关应可见`).toBeVisible()
  const checked = await control.getAttribute('aria-checked') === 'true'
    || await control.getAttribute('data-state') === 'checked'
  if (checked !== enabled) await clickWhenReady(control)
  await expect.poll(async () => await control.getAttribute('aria-checked') === 'true'
    || await control.getAttribute('data-state') === 'checked', { message: `${label}开关状态应正确` }).toBe(enabled)
}

export async function pasteSettingsRichText(editor, html, label) {
  await flowExpect(editor, `${label}富文本编辑器应唯一存在`).toHaveCount(1)
  await flowExpect(editor, `${label}富文本编辑器应可编辑`).toBeEditable()
  await editor.fill('')
  await editor.focus()
  // Exercise the editor's normal paste/parser pipeline, without writing its internal model.
  await editor.evaluate((element, source) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', source)
    const document = new DOMParser().parseFromString(source, 'text/html')
    clipboardData.setData('text/plain', document.body.textContent || '')
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  }, html)
  await editor.blur()
  await flowExpect(editor, `${label}富文本粘贴后应有内容`).not.toBeEmpty()
  const expected = await editor.evaluate((element, source) => {
    const document = new DOMParser().parseFromString(source, 'text/html')
    return {
      text: (document.body.textContent || '').replace(/\s+/g, ' ').trim(),
      links: [...document.querySelectorAll('a[href]')].map(link => link.getAttribute('href')),
    }
  }, html)
  const actualText = await editor.evaluate(element => (element.textContent || '').replace(/\s+/g, ' ').trim())
  expect(actualText, `${label}应保留模板中的全部正文`).toBe(expected.text)
  flowExpect(actualText, `${label}正文不得在编辑器中丢失`).toBe(expected.text)
  const actualLinks = await editor.locator('a[href]').evaluateAll(links => links.map(link => link.getAttribute('href')))
  expect(actualLinks, `${label}应保留模板中的全部链接`).toEqual(expected.links)
  flowExpect(actualLinks, `${label}链接不得在编辑器中丢失`).toEqual(expected.links)
  return editor.innerHTML()
}

async function confirmConfig({ page, formId, container, label, inspectBusinessResponse, confirmPattern = CONFIRM }) {
  const responsePromise = page.waitForResponse(response => response.request().method() === 'PUT'
    && new URL(response.url()).pathname.endsWith(`/be/form/${formId}/config`), { timeout: scaleTimeout(45_000) })
  await clickWhenReady(container.getByRole('button', { name: confirmPattern, exact: true }))
  const response = await responsePromise
  const outcome = await inspectBusinessResponse(response, label)
  flowExpect(outcome.succeeded, `${label}必须成功才能继续`).toBe(true)
  await waitForUiReady(page)
  return response.request().postDataJSON()
}

export function assertAgreementPersistence(actual, submitted, label = '用户协议独立回读应与保存参数一致') {
  const expected = structuredClone(submitted)
  // Older deployments return the custom source marker. Current revisions omit it.
  if (actual?.source === 'custom' && !Object.hasOwn(expected, 'source')) expected.source = 'custom'
  if (!Object.hasOwn(actual ?? {}, 'source') && expected.source === 'custom') delete expected.source
  for (let index = 0; index < (expected.agreements?.length ?? 0); index += 1) {
    const entry = expected.agreements[index]
    if (Object.hasOwn(actual?.agreements?.[index] ?? {}, 'file') && !Object.hasOwn(entry, 'file')) entry.file = []
  }
  expect(actual, label).toEqual(expected)
  flowExpect(actual, `${label}，正文及所有配置必须完整一致`).toEqual(expected)
}

export function assertStoredSettings(form, settings, { published = false, notificationTemplates } = {}) {
  assertSignatoryAndFeedbackSettings(form, settings)
  if (settings.enhancements) assertEnhancedSettingsPersistence(form, settings.enhancements,
    published ? '发布后增强设置回读' : '草稿增强设置回读')
  if (settings.channel) {
    const stored = form?.share_config?.channel?.find(item => String(item.id) === String(settings.channel.id))
    for (const key of ['code', 'title', 'link', 'short_link', 'enabled',
      ...(Object.hasOwn(settings.channel, 'iframe') ? ['iframe'] : [])]) {
      flowExpect(stored?.[key], `分享渠道 ${key} 在保存和发布后必须保持一致`).toEqual(settings.channel[key])
    }
  }
  if (settings.submissionQuota) {
    assertSubmissionQuotaPersistence(form?.submit_config?.submission_quota, settings.submissionQuota,
      published ? '填报数量限制发布回读' : '填报数量限制草稿回读')
  }
  const agreement = form?.common_config?.[settings.agreement.configKey]
  assertAgreementPersistence(agreement, settings.agreement.storedParameters ?? settings.agreement.savedParameters,
    '用户协议发布回读应匹配实际保存参数')
  if (!settings.classificationTags.skipped) {
    expect(form?.submitted_config?.category_and_tag, '分类标签发布回读应匹配实际保存参数')
      .toEqual(settings.classificationTags.savedParameters)
  }
  let publishedNotifications
  if (published) {
    // Publication moves email content into the customized template resource.
    // Validate it independently; an empty form skeleton alone proves nothing.
    publishedNotifications = {
      managerNotification: settings.managerNotification.skipped
        ? structuredClone(settings.managerNotification)
        : assertPublishedNotification(form?.notification_config?.admin_notification,
          settings.managerNotification.savedParameters, notificationTemplates, { variant: 'manager' }),
      automationNotification: assertPublishedNotification(form?.notification_config?.user_notification,
        settings.automationNotification.savedParameters, notificationTemplates, { variant: 'automation' }),
    }
  } else {
    if (!settings.managerNotification.skipped) {
      assertNotificationPersistence(form?.notification_config?.admin_notification, settings.managerNotification.savedParameters,
        { variant: 'manager', label: '管理者通知草稿回读' })
    }
    assertNotificationPersistence(form?.notification_config?.user_notification, settings.automationNotification.savedParameters,
      { variant: 'automation', label: '自动化通知草稿回读' })
  }
  expect(form?.notification_config?.customized_feedback, settings.feedback.skipped
    ? '机构未启用自定义反馈时，保存与发布应保留原有配置'
    : '自定义反馈发布回读应匹配实际保存参数')
    .toEqual(settings.feedback.savedParameters)
  expect(form?.notification_config?.promotion_link, '底部推广发布回读应匹配实际保存参数')
    .toEqual(settings.promotion.savedParameters)
  return publishedNotifications
}

export function assertSubmissionQuotaPersistence(actual, expected, label = '填报数量限制') {
  expect(Number(actual?.enabled), `${label}应开启`).toBe(1)
  expect(Number(actual?.quota), `${label}上限应为 2`).toBe(2)
  expect(actual?.message, `${label}已满提示应完整保存`).toBe(expected.message)
  flowExpect({ enabled: Number(actual?.enabled), quota: Number(actual?.quota), message: actual?.message },
    `${label}开关、上限和提示语必须全部匹配才能继续`).toEqual({ enabled: 1, quota: 2, message: expected.message })
}

export async function configureSubmissionQuota({ page, formId, content, inspectBusinessResponse, readForm, logger }) {
  const toggle = page.getByRole('switch', { name: /^(?:填报数量限制开关|填報數量限制開關|Submission quantity limit switch)$/i })
  await openFormSettingsMenu(page, 'form', { ready: toggle, formId, logger, label: '打开填报数量限制设定' })
  await setSwitch(toggle, true, '填报数量限制')
  const container = toggle.locator('xpath=ancestor::div[contains(@class,"fb-rounded-lg")][1]')
  const quantity = container.getByPlaceholder(/^(?:请输入数字|請輸入數字|Please enter a number)$/i)
  if (!await quantity.isVisible()) {
    await clickWhenReady(container.getByRole('button', { name: /^(?:编辑填报数量限制|編輯填報數量限制|Edit submission quantity limit)$/i }))
  }
  await flowExpect(quantity, '填报数量上限输入框应唯一且可编辑').toBeEditable()
  await quantity.fill(String(content.quota))
  await expect(quantity, '填报数量上限输入框应回显 2').toHaveValue('2')
  const inputs = container.locator('input')
  await flowExpect(inputs, '数量限制编辑区应包含上限和已满提示两个输入框').toHaveCount(2)
  const message = inputs.nth(1)
  await flowExpect(message, '已满提示输入框应可编辑').toBeEditable()
  await message.fill(content.message)
  await expect(message, '已满提示应回显本次配置内容').toHaveValue(content.message)
  const payload = await confirmConfig({ page, formId, container, label: '保存填报数量限制', inspectBusinessResponse,
    confirmPattern: /^(?:确认|確定|確認|确定|Confirm)$/i })
  const savedParameters = payload.submit_config?.submission_quota
  assertSubmissionQuotaPersistence(savedParameters, content, '填报数量限制保存请求')
  assertSubmissionQuotaPersistence((await readForm()).submit_config?.submission_quota, content, '填报数量限制独立接口回读')
  await reloadSavedFormPage(page, { label: '填报数量限制保存后刷新回读' })
  // The app shell can finish loading before the settings component mounts.
  await flowExpect(toggle, '刷新后应加载填报数量限制设置').toBeVisible({ timeout: scaleTimeout(45_000) })
  await flowExpect(toggle, '刷新后数量限制开关应保持开启').toHaveAttribute('data-state', 'checked')
  await expect(container, '刷新后应显示完整已满提示').toContainText(content.message)
  await expect(container.getByText(String(content.quota), { exact: true }), '刷新后应显示上限 2').toBeVisible()
  assertSubmissionQuotaPersistence((await readForm()).submit_config?.submission_quota, content, '填报数量限制刷新回读')
  logger('success', '填报数量限制已开启，上限 2，提示语已保存并通过刷新回读', { quota: content.quota, message: content.message })
  return { ...content, savedParameters }
}

export async function configureAgreement({ page, formId, content, inspectBusinessResponse, readForm, logger }) {
  const toggle = page.getByRole('switch', { name: /(?:用户|用戶)(?:隐私|隱私)?(?:协议|協議)(?:开关|開關)|User (?:privacy )?agreement switch/i })
  await openFormSettingsMenu(page, 'form', { ready: toggle, formId, logger, label: '打开用户协议设定' })
  await setSwitch(toggle, true, '用户协议')
  const nameInput = page.getByPlaceholder(/请输入自定义协议名称|請輸入自訂協議名稱|Enter a custom agreement name/i)
  if (!await nameInput.isVisible()) await clickWhenReady(page.getByRole('button', { name: /编辑.*协议|編輯.*協議|Edit user agreement content/i }))
  await nameInput.fill(content.name)
  await setSwitch(page.getByRole('switch', { name: /填写前阅读开关|填寫前閱讀開關|Read before filling switch/i }), false, '填写前阅读')
  const editor = page.locator('.privacy-policy__editor .ProseMirror[contenteditable="true"]')
  const body = await pasteSettingsRichText(editor, content.body, '用户协议')
  const { result: payload, compatibility } = await withAgreementLocaleCompatibility({ page, formId, logger },
    () => confirmConfig({ page, formId, container: page, label: '保存用户协议', inspectBusinessResponse }))
  const configKey = Object.keys(payload.common_config || {}).find(key => /privacy_policy|terms_of_service/.test(key))
  flowExpect(configKey, '用户协议保存请求应包含协议配置').toBeTruthy()
  const savedParameters = payload.common_config[configKey]
  expect(Number(savedParameters.enabled), '用户协议应开启').toBe(1)
  expect(Number(savedParameters.confirm_required), '用户协议不启用填写前阅读').toBe(2)
  expect(savedParameters.name, '用户协议名称应保存').toBe(content.name)
  const entries = savedParameters.agreements ?? savedParameters.terms ?? savedParameters.content
  expect(JSON.stringify(entries), '用户协议内容应保存本次富文本正文').toContain(body.replace(/"/g, '\\"'))
  const detail = await readForm()
  const storedParameters = detail.common_config?.[configKey]
  assertAgreementPersistence(storedParameters, savedParameters)
  return { enabled: true, name: content.name, body, readBeforeFill: false, configKey, savedParameters, storedParameters, compatibility }
}

function feedbackHeader(page) {
  const headers = page.locator('section > header')
  return headers.filter({ has: page.locator('svg.lucide-circle-check') })
    .or(headers.filter({ has: page.getByRole('heading', { name: /^(自定义反馈|自訂[反回]饋|Custom feedback)$/i }) }))
    .or(headers.filter({ has: page.getByRole('switch', { name: /^(启用自定义反馈|啟用自訂[反回]饋|Enable custom feedback)$/i }) }))
}

export async function openFeedbackEditor(page, logger) {
  const header = feedbackHeader(page)
  await flowExpect(header, '自定义反馈区块必须唯一').toHaveCount(1)
  const heading = header.getByRole('heading')
  const toggle = header.getByRole('switch')
  await warnFixedCopy(page, logger, '自定义反馈标题', await heading.innerText(),
    { 'zh-CN': '自定义反馈', 'zh-HK': '自訂回饋', 'en-US': 'Custom feedback' })
  await flowExpect(toggle, '自定义反馈开关应唯一可见').toBeVisible()
  await warnFixedCopy(page, logger, '自定义反馈开关', await toggle.getAttribute('aria-label'),
    { 'zh-CN': '启用自定义反馈', 'zh-HK': '啟用自訂回饋', 'en-US': 'Enable custom feedback' })
  await setSwitch(toggle, true, '自定义反馈')
  const section = header.locator('..')
  const editorRoot = section.locator('.notification-email-template-editor, .message-custom-feedback__editor')
  const edit = section.getByRole('button').filter({ has: page.locator('svg.lucide-square-pen') })
    .or(section.getByRole('button', { name: /^(编辑(?:自定义反馈内容)?|編輯(?:自訂[反回]饋內容)?|Edit(?: custom feedback content)?)$/i }))
  await flowExpect(editorRoot.or(edit).filter({ visible: true }).first(), '自定义反馈应显示编辑器或编辑入口').toBeVisible()
  if (!await editorRoot.isVisible()) {
    await warnFixedCopy(page, logger, '自定义反馈编辑按钮', await edit.getAttribute('aria-label'),
      { 'zh-CN': '编辑自定义反馈内容', 'zh-HK': '編輯自訂回饋內容', 'en-US': 'Edit custom feedback content' })
    await clickWhenReady(edit)
  }
  return { section, editorRoot }
}

export async function configureFeedback({ page, formId, content, imagePath, uploadImage, inspectBusinessResponse, readForm, logger }) {
  const initialForm = await readForm()
  const features = initialForm?.team?.features
  const feature = Array.isArray(features) ? features.find(item => item?.feature_code === 'form_customized_feedback') : undefined
  const header = feedbackHeader(page)
  if (Array.isArray(features) && Number(feature?.enabled) !== 1
    && (feature || !await header.isVisible())) {
    await flowExpect(header, '机构未启用自定义反馈时应隐藏该区块').toBeHidden()
    const savedParameters = initialForm.notification_config?.customized_feedback
    logger('info', '当前机构未启用自定义反馈，保留已有配置')
    return { enabled: Number(savedParameters?.enabled) === 1, savedParameters, skipped: true, reason: 'team-feature-unavailable' }
  }
  const { section, editorRoot } = await openFeedbackEditor(page, logger)
  const editor = editorRoot.locator('.ProseMirror[contenteditable="true"]')
  await pasteSettingsRichText(editor, content.body, '自定义反馈')
  // Cover the enabled basic text styles, both list types, alignment, and links.
  for (const selector of [
    'h2', 'strong', 'em', 'u', 's', 'ul > li', 'ol > li', 'a[href="https://www.baidu.com/"]',
    '[style*="color"]', '[style*="background"]',
    '[style*="text-align"]',
  ]) {
    await expect(editor.locator(selector).first(), `自定义反馈富文本应保留 ${selector}`).toBeAttached()
  }
  const textBody = await editor.innerHTML()
  const imageInput = editorRoot.locator('input[type="file"][accept*="image"]')
  await flowExpect(imageInput, '自定义反馈富文本应提供图片上传').toHaveCount(1)
  await editor.press('ControlOrMeta+End')
  await editor.press('Enter')
  await uploadImage(page, imageInput, imagePath, { label: '自定义反馈图片' })
  await flowExpect(editor.locator('img').last(), '自定义反馈上传图片应显示').toBeVisible()
  const idAttribute = await editorRoot.evaluate(root => root.matches('.notification-email-template-editor')
    ? 'data-file-id' : 'data-upload-id')
  const uploadedImage = editor.locator('img').last()
  await flowExpect(uploadedImage, '反馈图片应带有服务器分配的文件标识').toHaveAttribute(idAttribute, /\S+/)
  const image = await uploadedImage.evaluate((element, attribute) => ({
    src: element.getAttribute('src'), alt: element.getAttribute('alt'), fileId: element.getAttribute(attribute),
  }), idAttribute)
  await editor.blur()
  const payload = await confirmConfig({ page, formId, container: section, label: '保存自定义反馈', inspectBusinessResponse })
  const savedParameters = payload.notification_config?.customized_feedback
  expect(savedParameters?.enabled, '自定义反馈应开启').toBe(1)
  // Image node views contain resize handles that intentionally do not serialize.
  const textComparison = await page.evaluate(({ saved, expected }) => {
    const normalized = html => {
      const document = new DOMParser().parseFromString(html, 'text/html')
      document.querySelectorAll('img, .ProseMirror-trailingBreak, .ProseMirror-separator').forEach(node => node.remove())
      while (document.body.lastElementChild?.tagName === 'P'
        && document.body.lastElementChild.innerHTML === '') document.body.lastElementChild.remove()
      return document.body.innerHTML
    }
    return { actual: normalized(saved), expected: normalized(expected) }
  }, { saved: savedParameters?.body ?? '', expected: textBody })
  expect(textComparison.actual, '自定义反馈应完整保存全部文字、列表、链接和样式').toBe(textComparison.expected)
  const savedImages = await page.evaluate(({ html, idAttribute }) => {
    const document = new DOMParser().parseFromString(html, 'text/html')
    return [...document.querySelectorAll('img')].map(element => ({
      src: element.getAttribute('src'), alt: element.getAttribute('alt'), fileId: element.getAttribute(idAttribute),
    }))
  }, { html: savedParameters?.body ?? '', idAttribute })
  expect(savedImages, '自定义反馈应保存本次上传的图片及上传标识').toEqual([image])
  flowExpect(textComparison.actual, '自定义反馈正文必须完整保存').toBe(textComparison.expected)
  flowExpect(savedImages, '自定义反馈图片必须完整保存').toEqual([image])
  const detail = await readForm()
  expect(detail.notification_config?.customized_feedback, '自定义反馈独立回读应匹配').toEqual(savedParameters)
  return { enabled: true, body: savedParameters.body, savedParameters }
}

export async function configurePromotion({ page, formId, content, inspectBusinessResponse, readForm, redirect = 'manual' }) {
  const toggle = page.getByRole('switch', { name: /启用推广|啟用推廣|Enable promotion/i })
  const section = page.locator('section').filter({ has: toggle }).last()
  await setSwitch(toggle, true, '底部推广')
  const buttonInput = section.getByRole('textbox', { name: /按钮名称|按鈕名稱|Button name/i })
  if (!await buttonInput.isVisible()) await clickWhenReady(section.getByRole('button', { name: /编辑|編輯|Edit bottom promotion/i }))
  await buttonInput.fill(content.buttonText)
  await clickWhenReady(section.getByRole('radio', { name: /跳转链接|跳轉連結|Redirect link/i }))
  await section.getByRole('textbox', { name: /链接|連結|Paste link/i, exact: true }).fill(content.link)
  const timed = section.getByRole('checkbox', { name: /^(自动跳转|自動跳轉|Automatic redirect)$/i })
  const immediate = section.getByRole('checkbox', { name: /^(立即跳转|立即跳轉|Immediate redirect)$/i })
  if (!await timed.isChecked()) await clickWhenReady(timed)
  await flowExpect(immediate, '启用延时跳转应关闭立即跳转').not.toBeChecked()
  await section.getByRole('spinbutton').fill('5')
  if (redirect !== 'timed') {
    await clickWhenReady(immediate)
    await flowExpect(timed, '启用立即跳转应自动关闭延时跳转').not.toBeChecked()
    await flowExpect(immediate, '立即跳转开关应开启').toBeChecked()
    if (redirect === 'manual') await clickWhenReady(immediate)
  }
  const payload = await confirmConfig({ page, formId, container: section, label: '保存底部推广', inspectBusinessResponse })
  const savedParameters = payload.notification_config?.promotion_link
  expect(savedParameters?.enabled, '底部推广应开启').toBe(1)
  expect(savedParameters?.button_text, '底部推广按钮名称应保存').toBe(content.buttonText)
  expect(savedParameters?.selected, '底部推广应选择跳转链接').toBe('href')
  flowExpect(savedParameters?.immediate_redirect, '保存的立即跳转开关应匹配选择').toBe(redirect === 'immediate' ? 1 : 2)
  flowExpect(savedParameters?.auto_redirect, '保存的倒计时和秒数应匹配选择').toEqual(
    redirect === 'timed' ? { enabled: 1, seconds: 5 } : { enabled: 2, seconds: null })
  expect(savedParameters?.actions, '推广地址应与本次配置一致').toEqual([{ type: 'href', link: content.link }])
  const detail = await readForm()
  expect(detail.notification_config?.promotion_link, '底部推广独立回读应匹配').toEqual(savedParameters)
  return { enabled: true, ...content, savedParameters }
}

export async function configurePostCollectionSettings({
  page, formId, title, siteBaseUrl, logger, artifactWriter, imagePath,
  uploadImage, inspectBusinessResponse, readForm, setPhase,
  enhancementItems, enhancementChoices,
}, { activity, assertClassificationTagOptionsAvailable, signatoryEnabled = true, systemFeedbackEnabled = false } = {}) {
  const content = createFormSettingsContent({ title, formId, siteBaseUrl, activity })
  const args = { page, formId, logger, inspectBusinessResponse, readForm }
  let submissionQuota
  if (content.submissionQuota) {
    setPhase('填报数量限制')
    submissionQuota = await configureSubmissionQuota({ ...args, content: content.submissionQuota })
  }
  setPhase('用户协议')
  const agreement = await configureAgreement({ ...args, content: content.agreement })
  setPhase('分类与标签')
  const classificationTags = await configureFormClassificationTags({
    page, formId, logger, assertOptionsAvailable: assertClassificationTagOptionsAvailable,
  })
  setPhase('管理者通知')
  await openFormSettingsMenu(page, 'permission', {
    ready: page.getByRole('switch', { name: /^(管理者通知开关|管理者通知開關|Manager notification switch)$/i }),
    formId, logger, label: '打开权限设定和管理者通知',
  })
  const managerNotification = await configureManagerNotification({ page, formId, content: content.managerNotification, logger, readForm })
  setPhase('消息及触达')
  await openFormSettingsStep(page, 'message', {
    ready: page.getByRole('switch', { name: /^(启用消息通知|啟用訊息通知|Enable message notifications)$/i }),
    formId, logger, label: '进入消息及触达',
  })
  const automationNotification = await configureAutomationNotification({ page, formId, content: content.automationNotification, logger, readForm })
  setPhase('联署名单与系统反馈提示语')
  const signatoryList = await configureSignatoryList(args, enhancementItems, signatoryEnabled ? 1 : 2)
  const systemFeedback = await configureSystemFeedback(args, systemFeedbackEnabled ? 1 : 2)
  setPhase('自定义回馈与底部推广')
  const feedback = await configureFeedback({ ...args, content: content.feedback, imagePath, uploadImage })
  const promotion = await configurePromotion({ ...args, content: content.promotion })
  setPhase('结果展示、查询及查看二维码')
  const enhancements = await configureEnhancedMessageSettings({ ...args, items: enhancementItems,
    choices: enhancementChoices })
  setPhase('创建分享渠道')
  const channel = await createFormShareChannel({ page, formId, channelName: content.channelName, logger })
  const settings = { schemaVersion: 1, runMarker: content.runMarker, environment: content.environment,
    channel, ...(submissionQuota && { submissionQuota }), agreement, classificationTags, managerNotification,
    automationNotification, feedback, promotion, enhancements,
    signatoryList, systemFeedback }
  assertStoredSettings(await readForm(), settings)
  if (artifactWriter) await artifactWriter.writeFile('form-settings.json', JSON.stringify(settings, null, 2), {
    encoding: 'utf8', type: 'attachment', mimeType: 'application/json',
  })
  logger('success', '发布前全部设置已保存并回读，配置记录已准备供后续脚本使用', { formId, runMarker: content.runMarker })
  return settings
}
