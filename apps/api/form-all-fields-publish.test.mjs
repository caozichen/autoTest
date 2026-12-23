import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { basename } from 'node:path'
import test from 'node:test'
import { ONE_PIXEL_PNG } from './support/form-all-fields-submit-full-run-fixture.mjs'

import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { assertPublicDesignerContent } from '../../scripts/support/form-designer-rich-content.mjs'
import { run as runMainland } from '../../scripts/form-all-fields-publish-mainland.ui.spec.mjs'
import {
  ADVANCED_FIELD_TYPES,
  CASCADER_LEVEL_VALUES,
  COMMON_FIELD_TYPES,
  CONTACT_FIELD_TYPES,
  DEFAULT_HEADER_IMAGE_PATH,
  DESCRIPTION_FIELD_CONTENT,
  DESCRIPTION_FIELD_TITLE,
  DIVIDER_TEXT,
  EXPECTED_FIELD_SEQUENCE,
  EXPECTED_SERVER_FIELD_SEQUENCE,
  FORM_CONTENT_HEADING,
  FORM_CONTENT_ITEMS,
  FORM_SUBTITLE,
  REQUIRED_FIELD_TYPES,
  assertOnlySavedImageReferencesChanged,
  assertSavedPayloads,
  inspectBusinessResponse,
  requireGroupKey,
  run,
} from '../../scripts/form-all-fields-publish.ui.spec.mjs'

function createScreenshotArtifactWriter(captures, stepId) {
  return {
    async captureScreenshot(page, relativePath, options) {
      const artifact = {
        executionId: 'run-record-001',
        stepId,
        attemptId: 'attempt-001',
        absolutePath: `/tmp/autotest-artifacts/run-record-001/${stepId}/attempt-001/${relativePath}`,
        relativePath,
        type: 'screenshot',
        mimeType: 'image/png',
        sizeBytes: 128,
        createdAt: '2026-09-04T08:00:00.000Z',
      }
      captures.push({ page, relativePath, options, artifact })
      return artifact
    },
  }
}

const IMAGE_FILE_NAME = basename(DEFAULT_HEADER_IMAGE_PATH)

test('only persisted references for the newly uploaded header and choice images explain a dirty draft', () => {
  const uploadId = 'header-upload'
  const image = { upload_id: uploadId, position: { x: '50%', y: '50%' } }
  const draft = {
    itemsPayload: { items: [{ type_code: 'radio', item_key: 'radio', option: {
      choices: [
        { value: 'choice-1', quantity: 9, image_url: 'https://files.test/files/a.png', upload_id: 'choice-upload' },
        { value: 'choice-2', quantity: 8, image_url: 'https://files.test/files/b.png', upload_id: 'other-upload' },
      ],
    } }] },
    configPayload: { theme_config: { header_image: { image }, form_title: { font_size: '32px' } } },
  }
  const stored = { id: 'header-file', path: 'files/header.png', position: image.position }
  const current = structuredClone(draft)
  current.configPayload.theme_config.header_image.image = structuredClone(stored)
  const currentChoice = current.itemsPayload.items[0].option.choices[0]
  delete currentChoice.upload_id
  currentChoice.image_id = 'choice-file'
  const otherChoice = current.itemsPayload.items[0].option.choices[1]
  delete otherChoice.upload_id
  otherChoice.image_id = 'other-choice-file'
  const savedItems = structuredClone(current.itemsPayload.items)
  const check = (payload, header = stored, upload = uploadId, items = savedItems) =>
    assertOnlySavedImageReferencesChanged(draft, payload, header, upload, items)
  check(current)
  const convertedHeader = { ...stored, path: 'files/header.webp' }
  check(current, convertedHeader)
  for (const path of ['other/header.webp', 'files/other.webp', 'files/header.jpg', 'files/header.webp?x']) {
    assert.throws(() => check(current, { ...stored, path }), /头图/)
  }
  assert.throws(() => check(current, { ...convertedHeader, id: 'other' }), /头图/)
  const convertedHeaderDraft = structuredClone(current)
  convertedHeaderDraft.configPayload.theme_config.header_image.image = convertedHeader
  check(convertedHeaderDraft, convertedHeader)
  assert.throws(() => check(convertedHeaderDraft, stored), /头图/)

  const convertedItems = structuredClone(savedItems)
  const convertedUrl = 'https://files.test/files/a.webp'
  convertedItems[0].option.choices[0].image_url = convertedUrl
  check(current, stored, uploadId, convertedItems)
  const convertedCurrent = structuredClone(current)
  convertedCurrent.itemsPayload.items[0].option.choices[0].image_url = convertedUrl
  check(convertedCurrent, stored, uploadId, convertedItems)
  assert.throws(() => check(convertedCurrent), /选项配图地址/)
  assert.equal(savedItems[0].option.choices[0].image_url, 'https://files.test/files/a.png')
  assert.equal(convertedCurrent.itemsPayload.items[0].option.choices[0].image_url, convertedUrl)

  for (const url of [
    'https://unrelated.test/files/a.webp',
    'http://files.test/files/a.webp',
    'https://files.test/other/a.webp',
    'https://files.test/files/a.webp?other=1',
    'https://files.test/files/a.webp#other',
    'https://files.test/files/a.jpg',
    'https://files.test/files/b.webp',
  ]) {
    const wrongItems = structuredClone(convertedItems)
    wrongItems[0].option.choices[0].image_url = url
    assert.throws(() => check(current, stored, uploadId, wrongItems), /选项配图回读地址/)
  }
  const wrongCurrent = structuredClone(convertedCurrent)
  wrongCurrent.itemsPayload.items[0].option.choices[0].image_url = otherChoice.image_url
  assert.throws(() => check(wrongCurrent, stored, uploadId, convertedItems), /设计器选项配图地址/)
  const webpDraft = structuredClone(draft)
  webpDraft.itemsPayload.items[0].option.choices[0].image_url = convertedUrl
  assert.throws(() => assertOnlySavedImageReferencesChanged(webpDraft, current, stored, uploadId, savedItems),
    /选项配图回读地址/)

  assert.throws(() => check(current, stored, 'another-upload'), /本次上传头图/)
  for (const key of ['id', 'path']) {
    for (const value of ['', 'unrelated-file']) {
      assert.throws(() => check(current, { ...stored, [key]: value }), /头图/)
    }
  }
  for (const key of ['value', 'image_id', 'image_url']) {
    const wrongItems = structuredClone(savedItems)
    wrongItems[0].option.choices[0][key] = 'different'
    assert.throws(() => check(current, stored, uploadId, wrongItems), /选项配图/)
  }
  for (const edit of [
    value => { value.itemsPayload.items[0].option.choices[0].quantity++ },
    value => { value.configPayload.theme_config.form_title.font_size = '28px' },
    value => { value.configPayload.theme_config.header_image.image.position.x = '0%' },
  ]) {
    const edited = structuredClone(current)
    edit(edited)
    assert.throws(() => check(edited), /未保存的改动/)
  }
})

test('public designer content retains both sizes on narrow screens and restores the viewport', async () => {
  const browser = await launchGoogleChrome()
  try {
    const viewport = { width: 1280, height: 800 }
    const page = await browser.newPage({ viewport })
    await page.setContent(`<h1 class="fb-runtime-form-title" style="font-size:32px">报名</h1>
      <p class="fb-runtime-form-subtitle" style="font-size:20px">活动说明</p>
      <div class="fb-runtime-form-content"><table><tr><td>时间</td><td>09:30</td></tr></table>
      <video controls src="about:blank"></video><a href="#file">报名.txt</a></div>`)
    const contract = { title: '32px', subtitle: '20px', tableText: '时间', video: 'about:blank',
      attachmentName: '报名.txt', attachment: '#file' }
    await assertPublicDesignerContent(page, contract)
    assert.deepEqual(page.viewportSize(), viewport)
    await page.addStyleTag({ content: '@media(max-width: 600px) { .fb-runtime-form-title { font-size: 12px !important } }' })
    await assert.rejects(assertPublicDesignerContent(page, contract), /窄屏公开页 title 字号/)
    assert.deepEqual(page.viewportSize(), viewport)
  } finally {
    await browser.close()
  }
})
const SYSTEM_ITEM_KEYS = ['duration', 'device', 'os', 'browser']
const SERVER_TYPE_BY_DESIGNER_TYPE = Object.freeze({
  idCard: 'id_card',
  landlinePhone: 'landline_phone',
  imageUpload: 'image_upload',
  fileUpload: 'file_upload',
  fieldGroup: 'field_group',
  matrixChoice: 'matrix_choice',
  ranking: 'sort',
})

test('records malformed saved payloads without throwing a secondary runtime error', async () => {
  const assertions = []
  let reachedEnd = false
  const revisionNo = await runWithAssertionRecorder(
    'form-all-fields-publish',
    (assertion) => assertions.push(assertion),
    () => {
      const result = assertSavedPayloads({
        itemsPayload: null,
        configPayload: null,
        title: 'expected title',
        today: { year: 2026, month: 9, day: 4 },
        endDate: { year: 2026, month: 10, day: 4 },
        radioOptionUploadIds: ['upload-1', 'upload-2'],
        headerUploadId: 'header-upload',
      })
      reachedEnd = true
      return result
    },
  )

  assert.equal(reachedEnd, true)
  assert.equal(Number.isNaN(revisionNo), true)
  assert.ok(assertions.length > 10)
  assert.ok(assertions.some((assertion) => (
    assertion.status === 'failed' && assertion.name.includes('payload.items 必须为数组')
  )))
  assert.ok(assertions.some((assertion) => (
    assertion.status === 'failed' && assertion.name.includes('系统推荐页面底色')
  )))
})

test('records malformed saved item entries without dereferencing null values', async () => {
  const assertions = []
  let reachedEnd = false

  await runWithAssertionRecorder(
    'form-all-fields-publish',
    (assertion) => assertions.push(assertion),
    () => {
      assertSavedPayloads({
        itemsPayload: { items: [null, 'invalid-item', 7] },
        configPayload: {},
        title: 'expected title',
        today: { year: 2026, month: 9, day: 4 },
        endDate: { year: 2026, month: 10, day: 4 },
        radioOptionUploadIds: ['upload-1', 'upload-2'],
        headerUploadId: 'header-upload',
      })
      reachedEnd = true
    },
  )

  assert.equal(reachedEnd, true)
  assert.ok(assertions.some((assertion) => (
    assertion.status === 'failed' && assertion.name.includes('服务端题目顺序')
  )))
})

test('records a missing group key and then stops as an explicit flow blocker', async () => {
  const assertions = []

  assert.throws(
    () => runWithAssertionRecorder(
      'form-all-fields-publish',
      (assertion) => assertions.push(assertion),
      () => requireGroupKey(null),
    ),
    /无法准确定位题组子题并继续流程/,
  )
  assert.ok(assertions.some((assertion) => (
    assertion.status === 'failed' && assertion.name.includes('data-field-key')
  )))
})

test('records unreadable and invalid business response bodies without stopping later work', async () => {
  const cases = [
    {
      label: '读取失败',
      response: {
        ok: () => true,
        status: () => 200,
        text: async () => { throw new Error('body released after navigation') },
      },
      expectedFailure: '',
      expectedSucceeded: true,
    },
    {
      label: '无效 JSON',
      response: {
        ok: () => true,
        status: () => 200,
        text: async () => '{not-json}',
      },
      expectedFailure: '接口应返回有效 JSON',
      expectedSucceeded: false,
    },
  ]

  for (const fixture of cases) {
    const assertions = []
    let reachedLaterWork = false
    const outcome = await runWithAssertionRecorder(
      'form-all-fields-publish',
      (assertion) => assertions.push(assertion),
      async () => {
        const inspected = await inspectBusinessResponse(fixture.response, fixture.label)
        reachedLaterWork = true
        return inspected
      },
    )

    assert.equal(reachedLaterWork, true)
    assert.equal(outcome.succeeded, fixture.expectedSucceeded)
    assert.deepEqual(outcome.body, {})
    assert.equal(outcome.bodyValid, false)
    if (fixture.expectedFailure) {
      assert.ok(assertions.some(({ status, name }) => (
        status === 'failed' && name.includes(fixture.expectedFailure)
      )))
    } else {
      assert.equal(outcome.warning, true)
      assert.equal(outcome.incomplete, true)
      assert.equal(outcome.bodyReadError, 'body released after navigation')
      assert.equal(assertions.some(({ status }) => status === 'failed'), false)
    }
  }
})

function sendJson(response, body) {
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function sendHtml(response, html) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(html)
}

function mockApplicationHtml({ mainland, hasSmsBalance }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Mock all-fields form activity</title>
  <style>
    body { font-family: sans-serif; }
    .palette { display: flex; flex-wrap: wrap; gap: 4px; }
    .form-field { min-height: 32px; margin: 4px; padding: 4px; border: 1px solid #ddd; }
    .field-panel { min-height: 80px; padding: 8px; border: 1px dashed #999; }
    .fb-edit-aside { min-height: 80px; }
    .fb-edit-aside label { display: block; margin: 4px; }
    .property-editor-range-number { display: flex; gap: 4px; }
    .fb-form-fields { margin-top: 8px; padding: 8px; border: 1px solid #aaa; }
    [role="dialog"] { position: relative; z-index: 10; margin: 8px; padding: 12px; border: 1px solid #555; background: #fff; }
    [data-fb-date-overlay] { position: fixed; z-index: 20; left: 400px; top: 120px; padding: 8px; background: #fff; border: 1px solid #333; }
    .fb-grid-cols-7 { display: grid; grid-template-columns: repeat(7, 32px); }
    .ProseMirror, .editable-div { min-height: 24px; padding: 2px; border: 1px solid #ddd; }
    .fb-runtime-form-info { padding: 8px; }
  </style>
</head>
<body>
  <main id="app"></main>
  <script>
    const app = document.querySelector('#app')
    const contactPresetTypes = ${JSON.stringify(CONTACT_FIELD_TYPES.slice(0, 3))}
    const paletteTypes = ${JSON.stringify([
      'contactGroup',
      ...CONTACT_FIELD_TYPES.slice(3),
      ...COMMON_FIELD_TYPES,
      'page', 'payment',
      ...new Set([...ADVANCED_FIELD_TYPES, 'description', 'divider']),
    ])}
    const formSubtitle = ${JSON.stringify(FORM_SUBTITLE)}
    const formRichTextHeading = ${JSON.stringify(FORM_CONTENT_HEADING)}
    const formRichTextItems = ${JSON.stringify(FORM_CONTENT_ITEMS)}
    const cascaderPath = ${JSON.stringify(CASCADER_LEVEL_VALUES)}
    const descriptionTitle = ${JSON.stringify(DESCRIPTION_FIELD_TITLE)}
    const descriptionContent = ${JSON.stringify(DESCRIPTION_FIELD_CONTENT)}
    const dividerText = ${JSON.stringify(DIVIDER_TEXT)}
    const serverTypeByDesignerType = ${JSON.stringify(SERVER_TYPE_BY_DESIGNER_TYPE)}
    const systemItemKeys = ${JSON.stringify(SYSTEM_ITEM_KEYS)}
    const fieldLabels = ${JSON.stringify({
      username: '姓名',
      mobile: '手机号',
      email: '邮箱',
      idCard: '身份证件',
      landlinePhone: '固定电话',
      address: '地址',
      birthday: '生日',
      input: '单行文本',
      textarea: '多行文本',
      radio: '单项选择',
      checkbox: '多项选择',
      select: '下拉选择',
      number: '数字',
      date: '日期',
      time: '时间',
      imageUpload: '图片上传',
      fileUpload: '文件上传',
      page: '分页',
      cascader: '级联选择',
      signature: '手写签名',
      fieldGroup: '题组',
      description: DESCRIPTION_FIELD_TITLE,
      divider: DIVIDER_TEXT,
      matrix: '矩阵题',
      matrixChoice: '矩阵选择',
      ranking: '排序题',
      rating: '评分题',
      nps: 'NPS',
    })}
    let fields = []
    let selectedKey = ''
    let sequence = 0
    let headerUpload = null
    let appliedPalette = null
    let cascaderDialogKey = ''
    let cascaderBatchLevel = null
    let activeDateTarget = null
    let calendarYear = 0
    let calendarMonth = 0

    const token = () => localStorage.getItem('token') || ''
    async function api(path, options = {}) {
      if (options.body && path.startsWith('/be/form/202/')) {
        options.body = JSON.stringify({ ...JSON.parse(options.body), expected_edit_token: localStorage.getItem('edit_token') })
      }
      const response = await fetch('/api' + path, {
        ...options,
        headers: { 'Content-Type': 'application/json', Authorization: token(), ...(options.headers || {}) },
      })
      const body = await response.json()
      const editToken = body?.data?.edit_token || body?.data?.form?.edit_token
      if (editToken && (options.method && options.method !== 'GET' || !localStorage.getItem('edit_token'))) {
        localStorage.setItem('edit_token', editToken)
      }
      const allowInjectedFailure = response.headers.get('x-autotest-allow-failure') === 'true'
      if (!allowInjectedFailure && (!response.ok || !body || body.code !== 0)) {
        throw new Error(body && body.message ? body.message : 'API business request failed')
      }
      return body
    }

    function button(text, attrs = '') {
      return '<button type="button" ' + attrs + '>' + text + '</button>'
    }
    function escapeHtml(value) {
      return String(value).replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      })[character])
    }
    function checkedSwitch(label, setting, checked) {
      return '<label>' + label + '<button type="button" role="switch" data-setting="' + setting +
        '" aria-checked="' + checked + '" data-state="' + (checked ? 'checked' : 'unchecked') + '"></button></label>'
    }
    function makeField(type, required = false, parentGroupCode = '') {
      sequence += 1
      return {
        type,
        key: type + '-' + sequence,
        label: fieldLabels[type] || type,
        required,
        parentGroupCode,
        children: type === 'fieldGroup' ? [] : undefined,
        settings: {
          collectToContact: (${mainland} && contactPresetTypes.includes(type)) || Boolean(parentGroupCode),
          choiceMode: type === 'cascader' ? 'single' : undefined,
        },
        checkboxOptionCount: type === 'checkbox' ? 2 : undefined,
        optionUploads: type === 'radio' ? [null, null] : undefined,
        levels: type === 'cascader' ? 2 : undefined,
        cascaderOptions: type === 'cascader' ? [] : undefined,
        description: type === 'description' ? '' : undefined,
      }
    }
    function rootFieldByKey(key) {
      return fields.find((field) => field.key === key) || null
    }
    function fieldByKey(key) {
      for (const field of fields) {
        if (field.key === key) return field
        const child = Array.isArray(field.children)
          ? field.children.find((candidate) => candidate.key === key)
          : null
        if (child) return child
      }
      return null
    }
    function insertAfterSelection(nextFields) {
      const selectedIndex = fields.findIndex((field) => field.key === selectedKey)
      const insertIndex = selectedIndex >= 0 ? selectedIndex + 1 : fields.length
      fields.splice(insertIndex, 0, ...nextFields)
      selectedKey = nextFields[nextFields.length - 1]?.key || selectedKey
    }
    function addContactChildren(group) {
      if (!group || group.type !== 'fieldGroup' || group.children.length) return
      group.children.push(...contactPresetTypes.map((type) => makeField(type, true, group.key)))
      selectedKey = group.children[group.children.length - 1].key
      renderDesignerFields()
      if (!${mainland}) showActivityConsentDialog()
    }
    function addType(type) {
      if (type === 'contactGroup') {
        const selected = rootFieldByKey(selectedKey)
        if (selected && selected.type === 'fieldGroup') {
          addContactChildren(selected)
          return
        }
        insertAfterSelection(contactPresetTypes.map((fieldType) => makeField(fieldType, fieldType === 'username')))
      } else if (type === 'page' && !fields.some((field) => field.type === 'page')) {
        const selectedIndex = fields.findIndex((field) => field.key === selectedKey)
        const insertIndex = selectedIndex >= 0 ? selectedIndex + 1 : fields.length
        const firstPage = makeField('page')
        const secondPage = makeField('page')
        fields.unshift(firstPage)
        fields.splice(insertIndex + 1, 0, secondPage)
        selectedKey = secondPage.key
      } else {
        insertAfterSelection([makeField(type)])
      }
      renderDesignerFields()
    }

    async function uploadImage(file, includeTheme) {
      const signature = await api('/base/file/browser-upload/signature', {
        method: 'POST',
        body: JSON.stringify({
          original_name: file.name,
          size: file.size,
          mime_type: file.type || 'image/jpeg',
          file_type: 'image',
          visibility: 'private',
        }),
      })
      const authorization = signature.data
      const storageResponse = await fetch(authorization.url, {
        method: authorization.method,
        headers: authorization.headers || {},
        body: file,
      })
      if (!storageResponse.ok) throw new Error('storage upload failed')
      let theme = null
      if (includeTheme) {
        theme = await api('/base/file/browser-upload/theme?upload_id=' + encodeURIComponent(authorization.upload_id))
      }
      const complete = await api('/base/file/browser-upload/complete', {
        method: 'POST',
        body: JSON.stringify({ upload_id: authorization.upload_id }),
      })
      return {
        ...complete.data,
        upload_id: authorization.upload_id,
        color_theme: theme && theme.data ? theme.data.color_theme : null,
      }
    }

    function renderFieldMarkup(field, containerPath = '') {
      let inner = '<div class="field-title">' + escapeHtml(field.label) + '</div>'
      if (field.type === 'fieldGroup') {
        inner = '<header class="field-group-header">' + escapeHtml(field.label) + '</header>' +
          '<div class="field-panel" data-group-key="' + field.key + '">' +
          field.children.map((child) => renderFieldMarkup(child, field.key)).join('') + '</div>'
      } else if (field.type === 'radio' && field.settings.allowImage) {
        inner += field.optionUploads.map((upload, index) =>
          '<label>选项' + (index + 1) + '<input type="file" accept="image/*" id="option-image-' +
          field.key + '-' + index + '" data-option-index="' + index + '">' +
          (upload ? '<img src="' + escapeHtml(upload.full_path) + '" alt="选项图片">' +
            '<button type="button" data-option-image-preview><img src="data:image/png;base64,' +
            ${JSON.stringify(ONE_PIXEL_PNG.toString('base64'))} + '" alt=""></button>' : '') + '</label>'
        ).join('')
        inner += '<label><input type="file" accept="image/*" id="option-image-' + field.key + '--1">' +
          '<img src="data:image/png;base64,' + ${JSON.stringify(ONE_PIXEL_PNG.toString('base64'))} + '" alt=""></label>'
      } else if (field.type === 'checkbox') {
        inner += Array.from({ length: field.checkboxOptionCount }, (_, index) =>
          '<button type="button" class="checkbox-option-handle" data-option-handle="' + index + '">选项' + (index + 1) + '</button>'
        ).join('')
        inner += button('添加选项', 'data-add-checkbox-option="' + field.key + '"')
      } else if (field.type === 'cascader') {
        inner += button('添加选项', 'data-open-cascader="' + field.key + '"')
      } else if (field.type === 'payment') {
        inner += '<div><div><div><button class="payment-tier-handle">档位</button></div></div><div class="ProseMirror" contenteditable="true"></div></div><button aria-label="删除" data-delete-payment><svg class="lucide-trash-2"></svg></button>'
      } else if (field.type === 'description') {
        inner = '<div class="editable-div description-title" contenteditable="true">' + escapeHtml(field.label) + '</div>' +
          '<div class="description-wrapper__desc-editor"><div class="ProseMirror" contenteditable="true">' +
          escapeHtml(field.description || '') + '</div></div>'
      } else if (field.type === 'divider') {
        inner = '<div class="fb-runtime-divider-text">' + escapeHtml(field.label) + '</div>'
      }
      if (['radio', 'checkbox', 'select'].includes(field.type)) {
        const optionCount = field.type === 'checkbox' ? field.checkboxOptionCount : 2
        for (let index = 0; index < optionCount; index += 1) {
          if (field.settings.optionValue) inner += '<button data-option-score-trigger data-score-index="' + index + '">' + (field.scores?.[index] ?? '') + '</button>'
          if (field.settings.optionQuota) inner += '<input data-option-quota-input data-quota-index="' + index + '" value="' + (field.quantities?.[index] || '') + '">'
          if (field.type !== 'select' && field.settings.choiceSupplement) inner += '<span data-choice-supplement-option><button role="checkbox" aria-checked="' + Boolean(field.supplements?.[index]) + '" data-supplement-index="' + index + '">补充信息</button></span>'
        }
      }
      return '<div class="form-field" draggable="true" data-component-type="' + field.type +
        '" data-container-path="' + escapeHtml(containerPath) + '" data-field-key="' + field.key + '">' + inner + '</div>'
    }

    function renderDesignerFields() {
      const canvas = document.querySelector('#fields')
      if (!canvas) return
      canvas.innerHTML = fields.map((field) => renderFieldMarkup(field)).join('')
      const paymentRemove = canvas.querySelector('[data-delete-payment]')
      if (paymentRemove) paymentRemove.onclick = () => {
        fields.splice(fields.findIndex(field => field.type === 'payment'), 1)
        selectedKey = fields[fields.length - 1].key
        renderDesignerFields()
      }
      canvas.querySelectorAll('.form-field').forEach((element) => {
        element.addEventListener('click', (event) => {
          if (event.target.closest('input[type="file"], button, [contenteditable="true"]')) return
          event.stopPropagation()
          selectedKey = element.dataset.fieldKey
          renderFieldEditor()
        })
      })
      canvas.querySelectorAll('.field-group-header').forEach((header) => {
        header.addEventListener('click', (event) => {
          event.stopPropagation()
          selectedKey = header.closest('.form-field').dataset.fieldKey
          renderFieldEditor()
        })
      })
      canvas.querySelectorAll('.field-panel').forEach((panel) => {
        panel.addEventListener('dragover', (event) => event.preventDefault())
        panel.addEventListener('drop', (event) => {
          event.preventDefault()
          addContactChildren(rootFieldByKey(panel.dataset.groupKey))
        })
      })
      canvas.querySelectorAll('[data-add-checkbox-option]').forEach((control) => {
        control.addEventListener('click', (event) => {
          event.stopPropagation()
          const field = fieldByKey(control.dataset.addCheckboxOption)
          field.checkboxOptionCount += 1
          renderDesignerFields()
        })
      })
      canvas.querySelectorAll('[data-open-cascader]').forEach((control) => {
        control.addEventListener('click', (event) => {
          event.stopPropagation()
          cascaderDialogKey = control.dataset.openCascader
          renderCascaderDialog()
        })
      })
      canvas.querySelectorAll('input[data-option-index]').forEach((input) => {
        input.addEventListener('change', async () => {
          const field = fieldByKey(input.closest('.form-field').dataset.fieldKey)
          const index = Number(input.dataset.optionIndex)
          field.optionUploads[index] = await uploadImage(input.files[0], false)
          renderDesignerFields()
        })
      })
      canvas.querySelectorAll('[data-option-quota-input]').forEach((input) => {
        input.addEventListener('input', () => {
          const field = fieldByKey(input.closest('.form-field').dataset.fieldKey)
          field.quantities ||= {}
          field.quantities[input.dataset.quotaIndex] = Number(input.value)
        })
      })
      canvas.querySelectorAll('[data-option-score-trigger]').forEach(control => {
        control.onclick = () => {
          selectedKey = control.closest('.form-field').dataset.fieldKey
          renderFieldEditor()
          document.querySelector('[data-option-score-settings]').click()
          document.querySelectorAll('[data-option-score-value] input')[Number(control.dataset.scoreIndex)].focus()
        }
      })
      canvas.querySelectorAll('[data-supplement-index]').forEach((control) => {
        control.addEventListener('click', () => {
          const field = fieldByKey(control.closest('.form-field').dataset.fieldKey)
          field.supplements ||= {}
          field.supplements[control.dataset.supplementIndex] = !field.supplements[control.dataset.supplementIndex]
          control.setAttribute('aria-checked', String(field.supplements[control.dataset.supplementIndex]))
        })
      })
      const description = fields.find((field) => field.type === 'description')
      const descriptionElement = description
        ? canvas.querySelector('.form-field[data-field-key="' + description.key + '"]')
        : null
      if (descriptionElement) {
        descriptionElement.querySelector('.description-title').addEventListener('input', (event) => {
          description.label = event.target.textContent
        })
        descriptionElement.querySelector('.description-wrapper__desc-editor .ProseMirror').addEventListener('input', (event) => {
          description.description = event.target.innerHTML
        })
      }
      renderFieldEditor()
    }

    function renderFieldEditor() {
      const editor = document.querySelector('.fb-edit-aside')
      if (!editor) return
      const field = fieldByKey(selectedKey)
      if (!field) {
        editor.innerHTML = ''
        return
      }
      const supportsRequired = field.type !== 'page' && field.type !== 'fieldGroup' &&
        field.type !== 'description' && field.type !== 'divider'
      let html = supportsRequired ? checkedSwitch('是否必填', 'required', field.required) : ''
      if (field.type === 'username') {
        html += checkedSwitch('采集称谓', 'nameTitle', Boolean(field.settings.nameTitle))
      } else if (field.type === 'idCard') {
        html += checkedSwitch('自定义证件类型', 'customDocument', Boolean(field.settings.customDocument))
      } else if (field.type === 'input') {
        html += checkedSwitch('是否字数限制', 'lengthLimit', Boolean(field.settings.lengthLimit))
        html += '<div class="property-editor-range-number"><input placeholder="最小值" value="0"><input data-range="max" placeholder="最大值" value="' +
          escapeHtml(field.settings.maxLength || '') + '"></div>'
      } else if (field.type === 'radio') {
        html += checkedSwitch('允许用户输入', 'allowCustomizedText', Boolean(field.settings.allowCustomizedText))
        html += checkedSwitch('添加选项图片', 'allowImage', Boolean(field.settings.allowImage))
      } else if (field.type === 'checkbox') {
        html += checkedSwitch('选择限制', 'selectionLimit', Boolean(field.settings.selectionLimit))
        html += '<div class="property-editor-range-number"><input data-range="min" placeholder="最小值" value="' +
          escapeHtml(field.settings.minSelection || '') + '"><input data-range="max" placeholder="最大值" value="' +
          escapeHtml(field.settings.maxSelection || '') + '"></div>'
      } else if (field.type === 'number') {
        html += checkedSwitch('设置限制', 'numberLimit', Boolean(field.settings.numberLimit))
      } else if (field.type === 'date') {
        html += checkedSwitch('日期范围限定', 'dateLimit', Boolean(field.settings.dateLimit))
        html += '<div class="date-range-limit"><div><span>开始日期</span><button type="button" data-date-target="start">' +
          escapeHtml(field.settings.dateStart || '开始日期') + '</button></div><div><span>结束日期</span><button type="button" data-date-target="end">' +
          escapeHtml(field.settings.dateEnd || '结束日期') + '</button></div></div>'
      } else if (field.type === 'cascader') {
        html += button('多选', 'data-cascader-mode="multiple" aria-pressed="' + (field.settings.choiceMode === 'multiple') + '"')
      } else if (field.type === 'divider') {
        html += '<label>分割线文案<input placeholder="请输入分割线文案" data-divider-text value="' + escapeHtml(field.label) + '"></label>'
      }
      if (field.parentGroupCode || (${mainland} && contactPresetTypes.includes(field.type))) {
        html += checkedSwitch('是否收录联系人', 'collectToContact', Boolean(field.settings.collectToContact))
      }
      if (['radio', 'checkbox', 'select'].includes(field.type)) {
        html += '<label><button type="button" role="switch" aria-label="启用分数赋值" aria-checked="' + Boolean(field.settings.optionValue) + '" data-setting="optionValue"></button></label>'
        if (field.settings.optionValue) html += '<button data-option-score-settings>设置选项分数</button>'
        html += checkedSwitch('选项数量上限', 'optionQuota', Boolean(field.settings.optionQuota))
        if (field.type !== 'select') html += checkedSwitch('允许补充信息', 'choiceSupplement', Boolean(field.settings.choiceSupplement))
      }
      if (field.type === 'mobile' && ${hasSmsBalance}) {
        html += '<div><span>账户短信余量</span><span>100 条</span></div>'
        api('/be/sms/balance')
      }
      editor.innerHTML = html
      const openScoreDialog = () => {
        const dialog = document.createElement('div')
        dialog.setAttribute('role', 'dialog')
        dialog.setAttribute('aria-label', '设置选项分数')
        const count = field.type === 'checkbox' ? field.checkboxOptionCount : 2
        dialog.innerHTML = '<table><tbody>' + Array.from({ length: count }, (_, index) =>
          '<tr data-option-score-value="' + index + '"><td><input value="' + (field.scores?.[index] ?? '') + '"></td></tr>').join('') + '</tbody></table><button>保存</button><button>取消</button>'
        document.body.append(dialog)
        dialog.querySelectorAll('button')[1].onclick = () => dialog.remove()
        dialog.querySelector('button').onclick = () => {
          const empty = [...dialog.querySelectorAll('input')].find(input => !input.value.trim())
          if (empty) {
            empty.setAttribute('aria-invalid', 'true')
            empty.focus()
            return
          }
          field.scores = [...dialog.querySelectorAll('input')].map(input => input.value)
          dialog.remove()
          renderDesignerFields()
        }
      }
      editor.querySelector('[data-option-score-settings]')?.addEventListener('click', openScoreDialog)
      editor.querySelectorAll('[role="switch"]').forEach((control) => {
        control.addEventListener('click', () => {
          const setting = control.dataset.setting
          if (setting === 'required') field.required = !field.required
          else field.settings[setting] = !field.settings[setting]
          if (['allowImage', 'optionQuota', 'choiceSupplement'].includes(setting)) renderDesignerFields()
          else renderFieldEditor()
          if (setting === 'optionValue' && field.settings.optionValue) openScoreDialog()
        })
      })
      editor.querySelectorAll('[data-range]').forEach((input) => {
        input.addEventListener('input', () => {
          if (field.type === 'input' && input.dataset.range === 'max') field.settings.maxLength = Number(input.value)
          if (field.type === 'checkbox' && input.dataset.range === 'min') field.settings.minSelection = Number(input.value)
          if (field.type === 'checkbox' && input.dataset.range === 'max') field.settings.maxSelection = Number(input.value)
        })
      })
      editor.querySelectorAll('[data-date-target]').forEach((control) => {
        control.addEventListener('click', () => openDateOverlay(control.dataset.dateTarget))
      })
      editor.querySelectorAll('[data-cascader-mode]').forEach((control) => {
        control.addEventListener('click', () => {
          field.settings.choiceMode = control.dataset.cascaderMode
          renderFieldEditor()
        })
      })
      const dividerInput = editor.querySelector('[data-divider-text]')
      if (dividerInput) {
        dividerInput.addEventListener('input', () => {
          field.label = dividerInput.value
          const label = document.querySelector('.form-field[data-field-key="' + field.key + '"] .fb-runtime-divider-text')
          if (label) label.textContent = field.label
        })
      }
    }

    function openDateOverlay(target) {
      activeDateTarget = target
      const now = new Date()
      calendarYear = now.getFullYear()
      calendarMonth = now.getMonth()
      renderDateOverlay()
    }
    function renderDateOverlay() {
      document.querySelector('[data-fb-date-overlay]')?.remove()
      const overlay = document.createElement('div')
      overlay.setAttribute('data-fb-date-overlay', '')
      const days = new Date(calendarYear, calendarMonth + 1, 0).getDate()
      overlay.innerHTML = '<div><button type="button" data-calendar-prev><svg class="lucide-chevron-left"></svg></button>' +
        '<span>' + calendarYear + '年' + (calendarMonth + 1) + '月</span>' +
        '<button type="button" data-calendar-next><svg class="lucide-chevron-right"></svg></button></div>' +
        '<div class="fb-grid-cols-7">' + Array.from({ length: days }, (_, index) =>
          '<button type="button" data-calendar-day="' + (index + 1) + '">' + (index + 1) + '</button>'
        ).join('') + '</div>' + button('确定', 'data-calendar-confirm')
      document.body.appendChild(overlay)
      overlay.querySelector('[data-calendar-prev]').onclick = () => {
        calendarMonth -= 1
        if (calendarMonth < 0) { calendarMonth = 11; calendarYear -= 1 }
        renderDateOverlay()
      }
      overlay.querySelector('[data-calendar-next]').onclick = () => {
        calendarMonth += 1
        if (calendarMonth > 11) { calendarMonth = 0; calendarYear += 1 }
        renderDateOverlay()
      }
      overlay.querySelectorAll('[data-calendar-day]').forEach((control) => {
        control.onclick = () => {
          const day = String(control.dataset.calendarDay).padStart(2, '0')
          const value = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0') + '-' + day
          const field = fieldByKey(selectedKey)
          field.settings[activeDateTarget === 'start' ? 'dateStart' : 'dateEnd'] = value
          overlay.remove()
          renderFieldEditor()
        }
      })
    }

    function renderCascaderDialog() {
      document.querySelector('#cascader-dialog')?.remove()
      const field = fieldByKey(cascaderDialogKey)
      if (!field) return
      const dialog = document.createElement('div')
      dialog.id = 'cascader-dialog'
      dialog.setAttribute('role', 'dialog')
      dialog.innerHTML = '<h2>级联选项设置</h2><div role="tablist">' + [2, 3, 4, 5].map((level) =>
        '<button type="button" role="tab" data-cascader-level="' + level + '" aria-selected="' + (field.levels === level) + '">' + level + '级</button>'
      ).join('') + '</div><div class="cascader-level-columns">' + Array.from({ length: field.levels }, (_, index) =>
        '<section><span>第' + (index + 1) + '级</span>' + button('批量编辑', 'data-cascader-batch="' + index + '"') + '</section>'
      ).join('') + '</div>' + button('取消', 'data-cascader-cancel') + button('保存设置', 'data-cascader-save')
      document.body.appendChild(dialog)
      dialog.querySelectorAll('[data-cascader-level]').forEach((control) => {
        control.onclick = () => {
          field.levels = Number(control.dataset.cascaderLevel)
          renderCascaderDialog()
        }
      })
      dialog.querySelectorAll('[data-cascader-batch]').forEach((control) => {
        control.onclick = () => openCascaderBatch(Number(control.dataset.cascaderBatch))
      })
      dialog.querySelector('[data-cascader-cancel]').onclick = () => dialog.remove()
      dialog.querySelector('[data-cascader-save]').onclick = () => {
        dialog.remove()
        renderDesignerFields()
      }
    }
    function openCascaderBatch(level) {
      cascaderBatchLevel = level
      const field = fieldByKey(cascaderDialogKey)
      const dialog = document.createElement('div')
      dialog.id = 'cascader-batch-dialog'
      dialog.className = 'fb-fixed fb-inset-0'
      dialog.setAttribute('role', 'dialog')
      dialog.innerHTML = '<h3>批量编辑</h3><textarea placeholder="每行一个选项">' +
        escapeHtml(field.cascaderOptions[level] || '') + '</textarea>' + button('取消', 'data-batch-cancel') + button('确定', 'data-batch-confirm')
      document.body.appendChild(dialog)
      dialog.querySelector('[data-batch-cancel]').onclick = () => dialog.remove()
      dialog.querySelector('[data-batch-confirm]').onclick = () => {
        field.cascaderOptions[cascaderBatchLevel] = dialog.querySelector('textarea').value.trim()
        dialog.remove()
      }
    }

    function showActivityConsentDialog() {
      if (document.querySelector('#activity-consent')) return
      const dialog = document.createElement('div')
      dialog.id = 'activity-consent'
      dialog.setAttribute('role', 'dialog')
      dialog.innerHTML = '<h2>代为报名设置确认</h2><p>支持在题组创建姓名题型并收录联系人。</p>' + button('我已知悉', 'data-activity-consent')
      document.body.appendChild(dialog)
      dialog.querySelector('[data-activity-consent]').onclick = async () => {
        await api('/be/form/202/activity/update-props', { method: 'PUT', body: JSON.stringify({ enrollment_type: 'proxy' }) })
        await api('/be/form/202', { method: 'GET' })
        dialog.remove()
      }
    }

    function formItemsPayload(title) {
      const flattened = []
      let sort = 0
      function append(field, groupCode = '') {
        const commonConfig = {}
        if (groupCode || (${mainland} && contactPresetTypes.includes(field.type))) {
          commonConfig.collect_to_contact = {
            enabled: field.settings.collectToContact ? 1 : 2,
            anchor: '',
          }
        }
        const ruleConfig = { required: { enabled: field.required ? 1 : 2 } }
        sort += 1
        const item = {
          type_code: serverTypeByDesignerType[field.type] || field.type,
          item_key: field.key,
          label: field.label,
          description: field.type === 'description' ? field.description : '',
          customized_key: '',
          placeholder: '',
          sort,
          hidden: 2,
          private: 2,
          common_config: commonConfig,
          rule_config: ruleConfig,
          ...(groupCode ? { group_code: groupCode } : {}),
        }
        if (field.type === 'username') commonConfig.name_title = { enabled: field.settings.nameTitle ? 1 : 2 }
        if (field.type === 'idCard') commonConfig.collect_mode = { custom_enabled: field.settings.customDocument ? 1 : 2 }
        if (field.type === 'input') ruleConfig.length = { enabled: field.settings.lengthLimit ? 1 : 2, min: 0, max: field.settings.maxLength || null }
        if (field.type === 'radio') {
          commonConfig.allow_customized_text = { enabled: field.settings.allowCustomizedText ? 1 : 2 }
          commonConfig.allow_image = field.settings.allowImage ? 1 : 2
          item.option = { choices: field.optionUploads.map((upload, index) => ({
            title: '选项' + (index + 1),
            value: 'option_' + (index + 1),
            upload_id: upload?.upload_id || '',
          })) }
        }
        if (field.type === 'checkbox') {
          ruleConfig.length = {
            enabled: field.settings.selectionLimit ? 1 : 2,
            min: field.settings.minSelection || null,
            max: field.settings.maxSelection || null,
          }
          item.option = { choices: Array.from({ length: field.checkboxOptionCount }, (_, index) => ({
            title: '选项' + (index + 1), value: 'option_' + (index + 1),
          })) }
        }
        if (field.type === 'select') item.option = { choices: [1, 2].map(index => ({ title: '选项' + index, value: 'option_' + index })) }
        if (['radio', 'checkbox', 'select'].includes(field.type)) {
          commonConfig.option_quota = { enabled: field.settings.optionQuota ? 1 : 2 }
          commonConfig.option_value = { enabled: field.settings.optionValue ? 1 : 2 }
          item.option.choices.forEach((choice, index) => { choice.assigned_value = field.scores?.[index] })
          item.option.choices.forEach((choice, index) => { choice.quantity = field.quantities?.[index] })
          if (field.type !== 'select') commonConfig.choice_supplement = {
            enabled: field.settings.choiceSupplement ? 1 : 2,
            option_values: item.option.choices.filter((choice, index) => field.supplements?.[index]).map(choice => choice.value),
          }
        }
        if (field.type === 'number') {
          commonConfig.decimals = 2
          ruleConfig.length = { enabled: field.settings.numberLimit ? 1 : 2, min: 0, max: 100 }
        }
        if (field.type === 'date') ruleConfig.date_range = {
          enabled: field.settings.dateLimit ? 1 : 2,
          start: field.settings.dateStart || null,
          end: field.settings.dateEnd || null,
        }
        if (field.type === 'cascader') {
          commonConfig.type_mode = field.settings.choiceMode
          commonConfig.levels = field.levels
          item.option = { choices: [{
            name: field.cascaderOptions[0] || cascaderPath[0],
            value: 'east',
            sub_choices: [{
              name: field.cascaderOptions[1] || cascaderPath[1],
              value: 'jiangsu',
              sub_choices: [{ name: field.cascaderOptions[2] || cascaderPath[2], value: 'nanjing' }],
            }],
          }] }
        }
        if (field.type === 'description') item.subtitle = ''
        flattened.push(item)
        if (field.type === 'fieldGroup') field.children.forEach((child) => append(child, field.key))
      }
      fields.forEach((field) => append(field))
      for (const itemKey of systemItemKeys) {
        sort += 1
        flattened.push({
          label: itemKey,
          item_key: itemKey,
          customized_key: '',
          type_code: itemKey === 'duration' ? 'number' : 'input',
          sort,
          hidden: 1,
          private: 2,
        })
      }
      return {
        revision_no: 1,
        title,
        subtitle: formSubtitle,
        description: document.querySelector('.fb-runtime-form-info .ProseMirror').innerHTML,
        items: flattened,
      }
    }

    function formConfigPayload() {
      const palette = appliedPalette || ['#334155', '#2563eb', '#ffffff', '#f8fafc', '#0f766e', '#14b8a6', '#e2e8f0']
      return {
        revision_no: 1,
        theme_config: {
          wallpaper: { background_color: { enabled: 1, color: palette[4] }, background_image: null },
          form_container: { background_color: palette[6] },
          form_style: { selected: 'classic' },
          header_image: {
            hidden: 2,
            type: 'image',
            image: {
              upload_id: headerUpload?.upload_id || '',
              height: { default: 240 },
              postion: { x: '50%', y: '50%' },
            },
          },
          form_title: {
            title: { hidden: 2, text_align: 'left', font_size: document.querySelector('.fb-runtime-form-title').style.fontSize },
            subtitle: { hidden: 2, text_align: 'left', font_size: document.querySelector('.fb-runtime-form-subtitle').style.fontSize },
            description: { hidden: 2, text_align: 'left' },
          },
          submit_button: { background_color: palette[1], hidden: 2, text: '提交', font_size: '16px' },
          footer_logo: { hidden: 2 },
        },
        submit_config: { sequence_number: { enabled: 1, selected: '1' } },
      }
    }

    async function render() {
      if (location.pathname === '/form-activity/index') {
        app.innerHTML = '<button id="blank" class="option-card" role="button"><i class="arco-icon-file"></i><span class="option-card-title">从空白表单开始</span></button>'
        document.querySelector('#blank').onclick = async () => {
          const result = await api('/be/form', { method: 'POST', body: '{}' })
          setTimeout(() => { location.href = '/form-activity/designer?id=' + result.data.id }, 100)
        }
        return
      }

      if (location.pathname === '/form-activity/designer') {
        await api('/be/form/202?draft=1')
        app.innerHTML = [
          '<aside class="palette">' + paletteTypes.map((type) => button(type, 'draggable="true" data-component-type="' + type + '"')).join('') + '</aside>',
          button('预览', 'aria-label="预览" id="preview"'),
          '<form-designer></form-designer><div class="fb-runtime-form-info"><h1 class="fb-runtime-form-title"><div class="editable-div" contenteditable="true">未命名表单</div></h1>',
          '<div class="fb-runtime-form-subtitle"><div class="editable-div" contenteditable="true"></div></div>',
          '<div><div class="fb-richtext-editor"><div class="rich-toolbar">' +
            button('加粗', 'aria-label="加粗" data-rich-command="bold"') +
            button('更多', 'aria-label="更多" id="toolbar-more"') +
            ['video', 'attachment'].map(key => '<span data-toolbar-item="' + key + '">' + button(key, 'data-media="' + key + '"') + '</span>').join('') +
            '</div><div class="ProseMirror" contenteditable="true"></div></div></div></div>',
          '<div class="fb-richtext-editor"><div class="ProseMirror" contenteditable="true"></div></div>',
          '<section id="fields"></section>',
          '<aside class="fb-edit-aside"></aside>',
          '<section id="preview-settings"></section>',
          button('保存草稿', 'aria-label="保存草稿" id="save"'),
          '<div class="form-activity-step-nav"><span class="form-activity-step" id="settings">' +
            '<span class="form-activity-step__text">基础设置</span></span></div>',
          '<header><span>基础设置</span></header>',
          '<div role="dialog" id="collect-dialog"><h2>是否收录联系人</h2>' +
            button('确认收录到联系人', 'id="confirm-collect"') + '</div>',
        ].join('')
        document.querySelectorAll('.palette [data-component-type]').forEach((element) => {
          element.onclick = () => addType(element.dataset.componentType)
          element.ondragstart = (event) => event.dataTransfer.setData('text/plain', element.dataset.componentType)
        })
        const richEditor = document.querySelector('.fb-runtime-form-info > div > .fb-richtext-editor .ProseMirror')
        const designer = document.querySelector('form-designer')
        let saved = false
        designer.getHasUnsavedChanges = () => !saved
        designer.getSubmitPayload = () => {
          for (const [node, max] of [[richEditor, 1000], [document.querySelector('.description-wrapper__desc-editor .ProseMirror'), 1000], [document.querySelector('[data-component-type="payment"].form-field .ProseMirror'), 200]]) {
            const count = node?.textContent.length || 0
            if (count > max) throw Object.assign(new Error(max + ' 字，当前 ' + count), { code: 'FORM_DESIGNER_INVALID_RICH_TEXT_LENGTH' })
          }
          return { itemsPayload: { items: [] } }
        }
        document.querySelector('.fb-runtime-form-info').onclick = event => {
          if (event.target.closest('button, [contenteditable]')) return
          const aside = document.querySelector('.fb-edit-aside')
          aside.innerHTML = '<label>主标题字号<input data-font="title"></label><label>副标题字号<input data-font="subtitle"></label>'
          aside.querySelectorAll('input').forEach(input => input.oninput = () => {
            document.querySelector('.fb-runtime-form-' + input.dataset.font).style.fontSize = input.value + 'px'
          })
        }
        document.querySelector('#toolbar-more').onclick = () => {
          const menu = document.createElement('div')
          menu.setAttribute('role', 'dialog')
          menu.innerHTML = '<span data-toolbar-item="bulletList"><button>无序列表</button></span>'
          document.body.append(menu)
          menu.querySelector('button').onclick = () => {
            richMode = 'list'
            richListValues.push('')
            menu.remove()
            richEditor.focus()
          }
        }
        richEditor.onpaste = event => {
          event.preventDefault()
          richEditor.insertAdjacentHTML('beforeend', event.clipboardData.getData('text/html'))
        }
        document.querySelectorAll('[data-media]').forEach(control => {
          control.onclick = () => {
            const dialog = document.createElement('div')
            dialog.setAttribute('role', 'dialog')
            dialog.innerHTML = '<input type="file"><button>确定</button>'
            document.body.append(dialog)
            dialog.querySelector('button').onclick = () => {
              const file = dialog.querySelector('input').files[0]
              const src = location.origin + '/fixture-assets/' + encodeURIComponent(file.name)
              const el = document.createElement(control.dataset.media === 'video' ? 'video' : 'a')
              if (el.tagName === 'VIDEO') { el.controls = true; el.src = src }
              else { el.href = src; el.textContent = file.name }
              richEditor.append(el)
              dialog.remove()
            }
          }
        })
        let richMode = 'plain'
        let richHeadingValue = ''
        let richListValues = []
        let richSelectAll = false
        const renderRichEditor = () => {
          richEditor.innerHTML = (richHeadingValue
            ? '<p><strong>' + escapeHtml(richHeadingValue) + '</strong></p>'
            : '') + (richListValues.length
            ? '<ul>' + richListValues.map((item) => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul>'
            : '')
        }
        richEditor.addEventListener('keydown', (event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault()
            richSelectAll = true
            return
          }
          if (event.key === 'Backspace' && richSelectAll) {
            event.preventDefault()
            richHeadingValue = ''
            richListValues = []
            richMode = 'plain'
            richSelectAll = false
            renderRichEditor()
            return
          }
          richSelectAll = false
          if (event.key === 'Enter') {
            event.preventDefault()
            if (richMode === 'list') richListValues.push('')
          }
        })
        richEditor.addEventListener('beforeinput', (event) => {
          if (event.inputType !== 'insertText' || !event.data) return
          if (richMode === 'plain') return
          event.preventDefault()
          if (richMode === 'bold') {
            richHeadingValue += event.data
          } else if (richMode === 'list') {
            if (!richListValues.length) richListValues.push('')
            richListValues[richListValues.length - 1] += event.data
          }
          renderRichEditor()
        })
        document.querySelectorAll('[data-rich-command]').forEach((control) => {
          control.onmousedown = (event) => event.preventDefault()
          control.onclick = () => {
            if (control.dataset.richCommand === 'bold') {
              richMode = richMode === 'bold' ? 'plain' : 'bold'
            } else if (control.dataset.richCommand === 'insertUnorderedList') {
              richMode = 'list'
              if (!richListValues.length) richListValues.push('')
              renderRichEditor()
            }
            richEditor.focus()
          }
        })
        document.querySelector('#confirm-collect').onclick = () => {
          document.querySelector('#collect-dialog').innerHTML = [
            '<h2>联系人信息更新确认</h2>',
            '<label><input type="radio" name="initial-strategy" value="ignore">忽略，不更新</label>',
            button('确定', 'id="confirm-initial-strategy"'),
          ].join('')
          document.querySelector('#confirm-initial-strategy').onclick = async () => {
            if (${mainland}) {
              await api('/be/form/202/config', { method: 'PUT', body: JSON.stringify({
                submitted_config: { contact_collect_mode: {
                  enabled: 1, selected: document.querySelector('#collect-dialog input:checked').value, default: 'ignore',
                } },
              }) })
            }
            addType('contactGroup')
            document.querySelector('#collect-dialog').remove()
          }
        }
        document.querySelector('#preview').onclick = () => {
          const previewSettings = document.querySelector('#preview-settings')
          previewSettings.className = 'fb-form-fields'
          previewSettings.innerHTML = '<h2>呈现设置</h2>' + button('上传头图', 'aria-label="上传头图"') +
            '<input type="file" accept="image/*" data-header-upload>'
          previewSettings.querySelector('[data-header-upload]').onchange = async (event) => {
            headerUpload = await uploadImage(event.target.files[0], true)
            const dialog = document.createElement('div')
            dialog.id = 'theme-dialog'
            dialog.setAttribute('role', 'dialog')
            dialog.innerHTML = '<h2>智能色系调色盘</h2>' + button('应用配色', 'data-apply-theme')
            document.body.appendChild(dialog)
            dialog.querySelector('[data-apply-theme]').onclick = () => {
              appliedPalette = headerUpload.color_theme.palette
              dialog.remove()
            }
          }
        }
        document.querySelector('#save').onclick = async () => {
          const id = new URL(location.href).searchParams.get('id')
          const title = document.querySelector('h1 .editable-div').textContent
          await api('/be/form/' + id + '/items', {
            method: 'PUT',
            body: JSON.stringify(formItemsPayload(title)),
          })
          await api('/be/form/' + id + '/config', {
            method: 'PUT',
            body: JSON.stringify(formConfigPayload()),
          })
          const toast = document.createElement('div')
          toast.textContent = '保存成功'
          saved = true
          app.appendChild(toast)
        }
        document.querySelector('#settings').onclick = () => {
          location.href = '/form-activity/settings?id=202'
        }
        renderDesignerFields()
        return
      }

      if (location.pathname === '/form-activity/settings') {
        await api('/be/form/202?draft=1')
        app.innerHTML = [
          button('发布', 'aria-label="发布" id="publish"'),
          ${mainland}
            ? button('填报设定', 'data-menu-key="form" id="form-settings"')
              + button('', 'role="switch" aria-label="填报开始结束时间开关" aria-checked="false"')
            : button('收录联系人设置', 'data-menu-key="collect-contact" id="contact-settings"'),
          '<section id="contact-panel"></section>',
        ].join('')
        if (!${mainland}) document.querySelector('#contact-settings').onclick = () => {
          document.querySelector('#contact-panel').innerHTML = [
            button('', 'role="switch" aria-label="是否收录联系人开关" aria-checked="true" data-state="checked"'),
            button('编辑', 'aria-label="是否收录联系人" id="edit-contact"'),
            '<div id="strategy"></div>',
          ].join('')
          document.querySelector('#edit-contact').onclick = () => {
            document.querySelector('#strategy').innerHTML = [
              '<label><input type="radio" name="strategy" value="ignore">忽略，不更新</label>',
              button('确认', 'aria-label="确认" id="confirm-contact"'),
            ].join('')
            document.querySelector('#confirm-contact').onclick = async () => {
              await api('/be/form/202/config', { method: 'PUT', body: JSON.stringify({ selected: 'ignore' }) })
              document.querySelector('#strategy').innerHTML = '<span>忽略，不更新</span>'
            }
          }
        }
        document.querySelector('#publish').onclick = async () => {
          await api('/be/form/202/publish', { method: 'POST', body: '{}' })
          setTimeout(() => { location.href = '/form-activity/list' }, 100)
        }
        return
      }

      if (location.pathname === '/form-activity/list') {
        app.innerHTML = [
          '<span class="form-activity-audit-tabs"><span>已发布</span></span>',
          '<input placeholder="请输入标题">',
          button('查询', 'aria-label="查询" id="search"'),
          '<section id="results"></section>',
        ].join('')
        document.querySelector('#search').onclick = async () => {
          const title = document.querySelector('input').value
          const result = await api('/be/form/list?filter%5Btitle%5D=' + encodeURIComponent(title))
          const record = result.data.list.find((item) => item.title === title)
          document.querySelector('#results').innerHTML = record
            ? '<a class="form-activity-list__title-link">' + escapeHtml(record.title) + '</a>'
            : ''
        }
      }
    }
    render()
  </script>
</body>
</html>`
}

async function checkCompleteForm({ mainland, environmentCode, execute }) {
  const hasSmsBalance = environmentCode === 'CN_PROD'
  const requests = []
  const apiResponses = []
  const signatureRequests = []
  const storageUploads = []
  const themeRequests = []
  const completeRequests = []
  let savedItemsPayload = null
  let savedConfigPayload = null
  let editVersion = 1
  const editToken = () => String(editVersion).padStart(64, '0')
  let savedTitle = ''
  let published = false
  let strategy = ''
  let forcedBusinessFailure = ''
  let uploadSequence = 0
  let storedAdditionalSettings = null
  let additionalSettingsCalls = 0
  const workflowEvents = []
  const notificationTemplates = {
    original: {
      admin: { submission_audit_approving: { email: {
        subject: '【反馈核准】{{表单名称[form.title]}}有新反馈待处理',
        body: '{{表单名称[form.title]}}有新反馈待处理，请完成反馈核准：{{表单链接[form.url]}}',
      } } },
      user: { submission_audit_rejected: { email: {
        subject: '{{表单名称[form.title]}}反馈核准未通过',
        body: '很抱歉，您提交的{{表单名称[form.title]}}反馈核准未通过。',
      } } },
    },
    customized: {
      admin: { submitted_success: { email: {
        subject: '自动化测试管理者邮件 fixture-settings-202',
        body: '<p><strong>管理者测试通知</strong> fixture-settings-202</p>',
        recipients: { users: [{ id: 2020, username: '测试管理员', is_creator: 1 }] },
      } } },
      user: { submitted_success: { email: {
        subject: '自动化测试提交邮件 fixture-settings-202',
        body: '<p>用户测试通知 fixture-settings-202</p><p><a href="https://www.baidu.com/">查看测试链接</a></p>',
      } } },
    },
  }
  const additionalSettings = {
    schemaVersion: 1,
    runMarker: 'fixture-settings-202',
    environment: environmentCode,
    agreement: {
      enabled: true, name: '自动化测试用户协议', readBeforeFill: false, configKey: 'privacy_policy',
      savedParameters: { enabled: 1, confirm_required: 2, name: '自动化测试用户协议', agreements: [{ content: '<p>本次创建测试协议</p>' }] },
    },
    classificationTags: {
      enabled: true, skipped: false, trigger: 'submitted_success',
      categories: [{ id: 'cat-202', name: '测试分类' }], tags: [{ id: '9007199254740993', name: '测试标签' }],
      savedParameters: { enabled: 1, user_behavior: [{ action: 'submitted_success', category: ['cat-202'], tag: ['9007199254740993'] }], item_types: [] },
    },
    managerNotification: { savedParameters: { enabled: 1, notifications: [{
      ...structuredClone(notificationTemplates.customized.admin.submitted_success.email),
      scenario_code: 'form.submitted_success', channel: 'email',
      recipients: { users: [{ id: 2020, username: '测试管理员' }] },
    }] } },
    automationNotification: { savedParameters: { enabled: 1, notifications: [{
      ...structuredClone(notificationTemplates.customized.user.submitted_success.email),
      scenario_code: 'form.submitted_success', channel: 'email',
    }] } },
    feedback: { savedParameters: { enabled: 1, content: '<h2>自动化测试完成</h2><ul><li>富文本反馈</li></ul>' } },
    promotion: { savedParameters: { enabled: 1, title: '自动化测试·访问百度', type: 'href', url: 'https://www.baidu.com/' } },
  }
  const uploadIntents = new Map()
  const screenshotCaptures = []
  const settingsArtifacts = []
  const artifactWriter = createScreenshotArtifactWriter(
    screenshotCaptures,
    'form-all-fields-publish',
  )
  artifactWriter.writeFile = async (relativePath, content, options) => {
    settingsArtifacts.push({ relativePath, content, options })
    return { relativePath, type: options.type, mimeType: options.mimeType }
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')

    if (request.method === 'GET' && url.pathname.startsWith('/fixture-assets/')) {
      response.writeHead(200, { 'Content-Type': 'image/png' })
      response.end(ONE_PIXEL_PNG)
      return
    }

    if (request.method === 'PUT' && url.pathname.startsWith('/storage/')) {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const uploadId = url.pathname.split('/').pop()
      const bytes = Buffer.concat(chunks)
      storageUploads.push({ uploadId, size: bytes.length, contentType: request.headers['content-type'] })
      response.writeHead(200)
      response.end()
      return
    }

    if (!url.pathname.startsWith('/api/')) {
      sendHtml(response, mockApplicationHtml({ mainland, hasSmsBalance }))
      return
    }

    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) : {}
    const recorded = {
      method: request.method,
      path: url.pathname,
      authorization: request.headers.authorization,
      body,
    }
    requests.push(recorded)

    if (request.method === 'POST' && url.pathname === '/api/base/file/browser-upload/signature') {
      uploadSequence += 1
      const uploadId = '550e8400-e29b-41d4-a716-' + String(446655440000 + uploadSequence).padStart(12, '0')
      uploadIntents.set(uploadId, { ...body, uploadId })
      signatureRequests.push({ ...recorded, uploadId })
      sendJson(response, {
        code: 0,
        message: 'success',
        data: {
          upload_id: uploadId,
          method: 'PUT',
          url: 'http://' + request.headers.host + '/storage/' + uploadId,
          headers: { 'Content-Type': body.mime_type },
          form_fields: {},
          expires_at: '2026-08-14 18:00:00',
        },
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/base/file/browser-upload/theme') {
      const uploadId = url.searchParams.get('upload_id')
      themeRequests.push({ ...recorded, uploadId })
      sendJson(response, {
        code: 0,
        message: 'success',
        data: {
          color_theme: {
            meta: { source: 'mock-jpeg' },
            palette: ['#334155', '#2563eb', '#ffffff', '#f8fafc', '#0f766e', '#14b8a6', '#e2e8f0'],
            light: {},
            dark: {},
          },
        },
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/base/file/browser-upload/complete') {
      const intent = uploadIntents.get(body.upload_id)
      completeRequests.push(recorded)
      assert.ok(intent, 'complete 必须引用已签名的 upload_id')
      sendJson(response, {
        code: 0,
        message: 'success',
        data: {
          id: uploadSequence,
          disk: 'oss',
          visibility: 'private',
          name: 'mock-' + uploadSequence + '.jpeg',
          path: 'develop/team-1/mock-' + uploadSequence + '.jpeg',
          size: intent.size,
          mime_type: intent.mime_type,
          original_name: intent.original_name,
          full_path: 'http://' + request.headers.host + '/fixture-assets/mock-' + uploadSequence + '.jpeg',
        },
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/be/form') {
      sendJson(response, {
        code: 0,
        message: 'success',
        data: { id: 202, form_id: 202, form_code: '951000000000000202' },
      })
      return
    }
    if (request.method === 'PUT' && url.pathname === '/api/be/form/202/activity/update-props') {
      assert.equal(body.expected_edit_token, editToken())
      editVersion += 1
      sendJson(response, { code: 0, message: 'success', data: { edit_token: editToken() } })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/be/form/202') {
      sendJson(response, {
        code: 0,
        message: 'success',
        data: { items: savedItemsPayload?.items ?? [], form: {
          edit_token: editToken(), status: published ? 'published' : 'draft',
          id: 202, form_id: 202, form_code: '951000000000000202',
          description: savedItemsPayload?.description, theme_config: savedConfigPayload?.theme_config,
          ...(storedAdditionalSettings ? {
            common_config: { privacy_policy: storedAdditionalSettings.agreement.savedParameters },
            submitted_config: { category_and_tag: storedAdditionalSettings.classificationTags.savedParameters },
            notification_config: {
              admin_notification: published ? { enabled: 1, notifications: [{
                scenario_code: 'form.submitted_success', channel: 'email',
                recipients: notificationTemplates.customized.admin.submitted_success.email.recipients,
                subject: null, body: null,
              }] } : storedAdditionalSettings.managerNotification.savedParameters,
              user_notification: published ? { enabled: 1 } : storedAdditionalSettings.automationNotification.savedParameters,
              customized_feedback: storedAdditionalSettings.feedback.savedParameters,
              promotion_link: storedAdditionalSettings.promotion.savedParameters,
            },
          } : {}),
        } },
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/be/sms/balance') {
      sendJson(response, { code: 0, data: { remaining_num: 100 } })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/be/form/202/notification/template') {
      workflowEvents.push('read-published-notification-templates')
      sendJson(response, { code: 0, message: 'success', data: notificationTemplates })
      return
    }
    if (request.method === 'PUT' && url.pathname === '/api/be/form/202/items') {
      assert.equal(body.expected_edit_token, editToken())
      editVersion += 1
      savedItemsPayload = body
      savedTitle = body.title
      sendJson(response, { code: 0, message: 'success', data: { revision_no: 1, edit_token: editToken() } })
      return
    }
    if (request.method === 'PUT' && url.pathname === '/api/be/form/202/config') {
      if (forcedBusinessFailure === 'save-config' && body.revision_no) {
        sendJson(response, { code: 422001, message: 'mock config business failure', data: null })
        return
      }
      if (body.revision_no) savedConfigPayload = body
      assert.equal(body.expected_edit_token, editToken())
      editVersion += 1
      strategy = body.submitted_config?.contact_collect_mode?.selected || body.selected || strategy
      sendJson(response, { code: 0, message: 'success', data: { revision_no: 1, edit_token: editToken() } })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/be/form/202/publish') {
      workflowEvents.push('publish')
      if (forcedBusinessFailure === 'publish') {
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Autotest-Allow-Failure': 'true',
        })
        response.end(JSON.stringify({ code: 403001, message: 'mock publish business failure', data: null }))
        return
      }
      published = true
      sendJson(response, {
        code: 0,
        message: 'success',
        data: {
          form_id: 202,
          form_code: '951000000000000202',
          revision_no: 1,
          status: 'published',
        },
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/be/form/list') {
      sendJson(response, {
        code: 0,
        message: 'success',
        data: {
          list: [{
            id: 202,
            form_id: 202,
            form_code: '951000000000000202',
            title: savedTitle,
            status: published ? 'published' : 'draft',
            current_revision_no: 1,
          }],
          total: 1,
        },
      })
      return
    }
    response.writeHead(404)
    response.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = 'http://127.0.0.1:' + address.port
    const logs = []
    const runScenario = (overrides = {}) => {
      const requestStart = requests.length
      const logStart = logs.length
      workflowEvents.length = 0
      additionalSettingsCalls = 0
      storedAdditionalSettings = null
      return execute({
        environmentCode,
        siteBaseUrl: origin + '/',
        apiBaseUrl: origin + '/api',
        ignoreHTTPSErrors: false,
        extraHTTPHeaders: { Authorization: 'Bearer all-fields-token' },
        artifactWriter,
        logger: (level, message, details) => {
          logs.push({ level, message, details })
          if (message.includes(mainland ? '内地基础设置没有全局收录联系人' : '联系人收录已开启，冲突策略')) {
            workflowEvents.push('contact-settings-complete')
          }
        },
        recordApiResponse: (response) => apiResponses.push(response),
        ...overrides,
      }, {
        // Keep this designer fixture focused on the surrounding workflow while
        // verifying that the settings stage is awaited and its output survives.
        configureAdditionalSettings: async ({ page, formId, title, artifactWriter: receivedWriter }) => {
          additionalSettingsCalls += 1
          assert.equal(String(formId), '202')
          assert.equal(title, savedTitle)
          assert.equal(receivedWriter, artifactWriter)
          assert.match(page.url(), /\/form-activity\/settings\?id=202/)
          assert.ok(logs.slice(logStart).some(log => log.message.includes(
            mainland ? '内地基础设置没有全局收录联系人' : '联系人收录已开启，冲突策略',
          )), '追加设置必须在本次联系人设置完成后调用')
          assert.equal(requests.slice(requestStart).some(entry => entry.path.endsWith('/publish')), false,
            '追加设置调用前不得发送发布请求')
          workflowEvents.push('additional-settings-start')
          await page.evaluate(() => { document.body.dataset.additionalSettings = 'complete' })
          storedAdditionalSettings = structuredClone(additionalSettings)
          workflowEvents.push('additional-settings-complete')
          return structuredClone(additionalSettings)
        },
        inspectPublishedPreview: async ({ page, phase }) => {
          assert.equal(published, true, '预览必须在表单发布之后执行')
          assert.equal(phase, '发布后预览')
          assert.match(page.url(), /\/form-activity\/settings\?id=202&step=share/)
          workflowEvents.push('published-preview')
          return { loaded: true, closed: true }
        },
      })
    }
    const assertions = []
    const result = await runWithAssertionRecorder(
      'form-all-fields-publish',
      (assertion) => assertions.push(assertion),
      runScenario,
    )
    assert.deepEqual(assertions.filter(({ status }) => status === 'failed').map(({ name }) => name), [])
    assert.equal(requests.some(({ path }) => path === '/api/be/sms/balance'), hasSmsBalance)
    assert.equal(assertions.some(({ name, status }) => (
      name === '手机号属性应显示实际短信余额' && status === 'passed'
    )), hasSmsBalance)
    assert.equal(screenshotCaptures.length, 0)

    assert.equal(result.formId, '202')
    assert.equal(result.formCode, '')
    assert.equal(result.formContract.formId, '202')
    assert.equal(result.formContract.formCode, '')
    assert.notEqual(result.formContract.formId, '951000000000000202')
    assert.equal(result.formContract.fieldKeys.radio, savedItemsPayload.items.find((item) => item.type_code === 'radio').item_key)
    assert.equal(additionalSettingsCalls, 1, '追加设置只执行一次，不能重复保存或创建分享渠道')
    assert.deepEqual(workflowEvents, [
      'contact-settings-complete', 'additional-settings-start', 'additional-settings-complete',
      'publish', 'published-preview', 'read-published-notification-templates',
    ], '必须先保存设置并发布表单，发布后预览，再独立读取发布后通知模板')
    const expectedSettings = {
      ...additionalSettings,
      preview: { loaded: true, closed: true },
      publishedNotifications: {
        managerNotification: {
          scenarioCode: 'submitted_success', channel: 'email',
          templatePath: 'customized.admin.submitted_success.email',
          template: notificationTemplates.customized.admin.submitted_success.email,
        },
        automationNotification: {
          scenarioCode: 'submitted_success', channel: 'email',
          templatePath: 'customized.user.submitted_success.email',
          template: notificationTemplates.customized.user.submitted_success.email,
        },
      },
    }
    assert.deepEqual(result.settings, expectedSettings, '创建输出应同时保留保存参数和发布后完整通知模板')
    assert.deepEqual(result.formContract.settings, expectedSettings, '追加设置必须沿用原 FORM_CONTRACT 映射传给下游')
    assert.deepEqual(JSON.parse(JSON.stringify(result.formContract)).settings, expectedSettings,
      '邮件富文本和超出安全整数范围的标签 ID 经 FORM_CONTRACT JSON 传递不能丢失')
    assert.equal(settingsArtifacts.length, 1, '发布后应重写最终设置记录')
    assert.equal(settingsArtifacts[0].relativePath, 'form-settings.json')
    assert.deepEqual(JSON.parse(settingsArtifacts[0].content), expectedSettings,
      '设置记录文件应完整保留最终发布模板，供下游脚本读取')
    assert.equal(result.status, 'published')
    assert.equal(result.browser, 'chrome')
    assert.equal(result.headless, true)
    assert.equal(result.pageCount, 3)
    assert.equal(result.totalComponentCount, EXPECTED_FIELD_SEQUENCE.length)
    assert.equal(result.requiredQuestionCount, REQUIRED_FIELD_TYPES.length)
    assert.deepEqual(result.publishResponse, {
      code: 0,
      message: 'success',
      data: {
        form_id: 202,
        form_code: '951000000000000202',
        revision_no: 1,
        status: 'published',
      },
    })
    assert.equal(result.publishedRecord.id, 202)
    assert.equal(result.publishedRecord.status, 'published')
    assert.match(result.title, /^自动化测试全题型表单-\d+$/)
    assert.equal(savedTitle, result.title)

    const publishApiResponse = apiResponses.find((response) => (
      response.method === 'POST' && response.name.endsWith('/be/form/202/publish')
    ))
    assert.deepEqual(publishApiResponse?.responseBody, result.publishResponse)
    assert.equal(publishApiResponse?.status, 200)
    assert.equal(publishApiResponse?.ok, true)

    const itemsApiResponse = apiResponses.find((response) => (
      response.method === 'PUT' && response.name.endsWith('/be/form/202/items')
    ))
    assert.deepEqual(itemsApiResponse?.requestBody, savedItemsPayload)
    assert.match(itemsApiResponse?.responseBody?.data?.edit_token, /^[a-f0-9]{64}$/)
    const { edit_token: itemsEditToken, ...itemsResponseData } = itemsApiResponse?.responseBody?.data ?? {}
    assert.notEqual(itemsEditToken, itemsApiResponse?.requestBody?.expected_edit_token)
    assert.deepEqual({ ...itemsApiResponse?.responseBody, data: itemsResponseData }, {
      code: 0,
      message: 'success',
      data: { revision_no: 1 },
    })

    const listApiResponse = apiResponses.find((response) => {
      if (response.method !== 'GET' || !response.name.endsWith('/be/form/list')) return false
      return new URL(response.url).searchParams.get('filter[title]') === result.title
    })
    assert.ok(listApiResponse, 'GET 列表响应必须保留查询参数并被采集')
    assert.equal(Object.hasOwn(listApiResponse, 'requestBody'), false)
    assert.equal(listApiResponse.responseBody.data.list[0].id, 202)

    assert.ok(savedItemsPayload, '必须发送真实 items 保存载荷')
    assert.equal(savedItemsPayload.revision_no, 1)
    assert.equal(savedItemsPayload.subtitle, FORM_SUBTITLE)
    assert.match(savedItemsPayload.description, /<strong>填写须知<\/strong>/)
    assert.match(savedItemsPayload.description, /<ul>/)
    for (const item of FORM_CONTENT_ITEMS) assert.ok(savedItemsPayload.description.includes(item))
    assert.ok(Array.isArray(savedItemsPayload.items))

    assert.ok(savedItemsPayload.items.every((item) => Number(item.sort) >= 1))
    const businessItems = savedItemsPayload.items.filter((item) => Number(item.hidden) !== 1)
    assert.deepEqual(businessItems.map((item) => item.type_code), EXPECTED_SERVER_FIELD_SEQUENCE)
    for (const systemKey of SYSTEM_ITEM_KEYS) {
      assert.ok(savedItemsPayload.items.some((item) => item.item_key === systemKey && item.hidden === 1))
    }
    const byType = (type) => savedItemsPayload.items.find((item) => item.type_code === type && !item.group_code)
    assert.equal(byType('username').common_config.name_title.enabled, 1)
    assert.equal(byType('id_card').common_config.collect_mode.custom_enabled, 1)
    assert.deepEqual(byType('input').rule_config.length, { enabled: 1, min: 0, max: 20 })
    assert.equal(byType('radio').common_config.allow_customized_text.enabled, 1)
    assert.equal(byType('radio').common_config.allow_image, 1)
    assert.equal(byType('radio').option.choices.length, 2)
    assert.ok(byType('radio').option.choices.every((choice) => choice.upload_id))
    assert.deepEqual(byType('checkbox').rule_config.length, { enabled: 1, min: 2, max: 3 })
    assert.equal(byType('checkbox').option.choices.length, 3)
    assert.equal(byType('number').rule_config.length.enabled, 1)
    assert.equal(byType('number').common_config.decimals, 2)
    assert.equal(byType('date').rule_config.date_range.enabled, 1)
    assert.match(byType('date').rule_config.date_range.start, /^\d{4}-\d{2}-\d{2}$/)
    assert.match(byType('date').rule_config.date_range.end, /^\d{4}-\d{2}-\d{2}$/)

    const cascader = byType('cascader')
    assert.equal(cascader.common_config.type_mode, 'multiple')
    assert.equal(cascader.common_config.levels, 3)
    assert.equal(cascader.option.choices[0].name, CASCADER_LEVEL_VALUES[0])
    assert.equal(cascader.option.choices[0].sub_choices[0].name, CASCADER_LEVEL_VALUES[1])
    assert.equal(cascader.option.choices[0].sub_choices[0].sub_choices[0].name, CASCADER_LEVEL_VALUES[2])

    const group = byType('field_group')
    assert.ok(group)
    const groupChildren = savedItemsPayload.items.filter((item) => item.group_code === group.item_key)
    assert.deepEqual(groupChildren.map((item) => item.type_code), ['username', 'mobile', 'email'])
    assert.ok(groupChildren.every((item) => item.rule_config.required.enabled === 1))
    assert.ok(groupChildren.every((item) => item.common_config.collect_to_contact.enabled === 1))
    assert.equal(byType('description').label, DESCRIPTION_FIELD_TITLE)
    assert.ok(byType('description').description.includes(DESCRIPTION_FIELD_CONTENT))
    assert.equal(byType('divider').label, DIVIDER_TEXT)
    assert.equal(savedItemsPayload.items.some((item) => item.type_code === 'payment'), false)

    assert.equal(signatureRequests.length, 3, '两张选项图和一张头图应分别申请签名')
    assert.equal(storageUploads.length, 3)
    assert.equal(completeRequests.length, 3)
    assert.equal(themeRequests.length, 1, '只有头图应请求系统推荐配色')
    assert.ok(signatureRequests.every((entry) => entry.body.original_name === IMAGE_FILE_NAME))
    assert.ok(signatureRequests.every((entry) => entry.body.mime_type === 'image/png'))
    assert.ok(signatureRequests.every((entry) => entry.body.file_type === 'image'))
    assert.ok(signatureRequests.every((entry) => entry.body.visibility === 'private'))
    assert.ok(storageUploads.every((entry) => entry.size > 0 && entry.contentType === 'image/png'))
    assert.equal(themeRequests[0].uploadId, signatureRequests[2].uploadId)

    assert.ok(savedConfigPayload, '必须发送真实 config 保存载荷')
    assert.equal(savedConfigPayload.revision_no, 1)
    assert.equal(savedConfigPayload.theme_config.header_image.image.upload_id, themeRequests[0].uploadId)
    assert.equal(savedConfigPayload.theme_config.submit_button.background_color, '#2563eb')
    assert.equal(savedConfigPayload.theme_config.form_container.background_color, '#e2e8f0')
    assert.equal(savedConfigPayload.theme_config.wallpaper.background_color.color, '#0f766e')
    assert.equal(strategy, 'ignore')
    const initialContactConfigs = requests.filter(entry => entry.body.submitted_config?.contact_collect_mode)
    if (mainland) {
      assert.equal(initialContactConfigs.length, 1, '内地首次联系人策略只保存一次')
      const [initialContactConfig] = initialContactConfigs
      assert.deepEqual(initialContactConfig?.body.submitted_config.contact_collect_mode,
        { enabled: 1, selected: 'ignore', default: 'ignore' }, '内地设计器首次弹窗必须保存收录和忽略策略')
      assert.ok(requests.indexOf(initialContactConfig) < requests.findIndex(entry => entry.body.theme_config),
        '首次联系人策略必须在保存完整草稿前完成')
    }
    assert.equal(
      requests.filter((entry) => entry.path === '/api/be/form/202/config' && entry.body.selected === 'ignore').length,
      mainland ? 0 : 1,
      mainland ? '内地策略已在设计器保存，不应伪造设置菜单写入' : '设置页负责持久化忽略策略',
    )
    assert.equal(published, true)

    const businessRequests = requests.filter((entry) => entry.path.startsWith('/api/be/') || entry.path.startsWith('/api/base/'))
    assert.ok(businessRequests.length >= 12)
    assert.ok(businessRequests.every((entry) => entry.authorization === 'Bearer all-fields-token'))
    assert.ok(logs.some((log) => log.level === 'success' && log.message.includes('全题型三页 UI 自动化执行完成')))

    if (mainland) {
      assert.ok(logs.some((log) => log.message.includes('内地联系人题初始化完成')))
      assert.ok(logs.some((log) => log.message.includes('内地基础设置没有全局收录联系人')))
      assert.equal(requests.filter((entry) => entry.path.includes('/activity/update-props')).length, 0)
      assert.ok(['username', 'mobile', 'email'].every((type) => byType(type).common_config.collect_to_contact.enabled === 1))
      return
    }

    if (environmentCode === 'HK_PROD') return

    forcedBusinessFailure = 'save-config'
    const saveConfigAssertions = []
    await assert.rejects(runWithAssertionRecorder(
      'form-all-fields-publish',
      (assertion) => saveConfigAssertions.push(assertion),
      runScenario,
    ), /保存表单配置必须成功/)
    const saveConfigFailureIndex = saveConfigAssertions.findIndex(({ status, name }) => (
      status === 'failed' && name.includes('保存表单配置业务码应为 0')
    ))
    assert.ok(saveConfigFailureIndex >= 0)
    assert.equal(workflowEvents.filter(event => event === 'publish').length, 0,
      '配置保存失败必须停止发布，不能继续使用旧配置')

    forcedBusinessFailure = 'publish'
    const publishAssertions = []
    const publishResult = await runWithAssertionRecorder(
      'form-all-fields-publish',
      (assertion) => publishAssertions.push(assertion),
      runScenario,
    )
    assert.equal(publishResult.status, 'published')
    assert.equal(screenshotCaptures.length, 1, '仅配置保存阻断流程应留下失败截图')
    const publishFailureIndex = publishAssertions.findIndex(({ status, name }) => (
      status === 'failed' && name.includes('发布表单业务码应为 0')
    ))
    const publishLaterAssertionIndex = publishAssertions.findIndex(({ status, name }) => (
      status === 'passed' && name.includes('已发布列表中应找到本次创建的全题型表单')
    ))
    assert.ok(publishFailureIndex >= 0)
    assert.ok(publishLaterAssertionIndex > publishFailureIndex)
    forcedBusinessFailure = ''
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

for (const { mainland, environmentCode, execute, name } of [
  { mainland: false, environmentCode: 'TEST', execute: run, name: 'creates, configures, uploads, saves, and publishes the complete three-page form' },
  { mainland: true, environmentCode: 'CN_PROD', execute: runMainland, name: 'mainland: confirms collection onboarding and publishes without a global collection settings menu' },
  { mainland: false, environmentCode: 'HK_PROD', execute: run, name: 'Hong Kong: publishes the complete form without an SMS balance control or request' },
]) {
  test(name, () => checkCompleteForm({ mainland, environmentCode, execute }))
}
