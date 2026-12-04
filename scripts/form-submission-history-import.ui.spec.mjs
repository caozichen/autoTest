import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import ExcelJS from 'exceljs'
import { closePlaywrightOnAbort, throwIfRunAborted } from './playwright-run-control.mjs'
import { resolveAdminLocale } from './support/admin-locale.mjs'
import { attachNetworkObserver } from './support/api-response-recorder.mjs'
import { expect as flowExpect, scaleTimeout } from './support/environment-timeouts.mjs'
import { launchGoogleChrome } from './support/google-chrome.mjs'
import { expect } from './support/recorded-expect.mjs'
import { buildAdminApiPath } from './support/submission-detail-fields.mjs'
import { createSubmissionWorkflowFixture, supportsSubmissionWorkflow } from './support/submission-workflow-fixture.mjs'

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const TITLE = 'AutoTest 历史反馈导入'
const SOURCE = 'AutoTest fixture'
const HISTORICAL_TIME = '2025-10-14 14:30:00'
const INVALID_EMAIL = 'invalid-email'
const EMAIL_EXAMPLE = 'example@example.com'
const META_KEYS = ['_source_system', '_original_feedback_no', '_original_submitted_at']
const ITEM = {
  input: 'input_autottest',
  duplicate: 'input_autotcopy',
  email: 'email_autotmail',
  group: 'field_group_autotgroup',
  child: 'input_autotchild',
  upload: 'file_upload_autotfile',
  image: 'image_upload_autotimage',
  signature: 'signature_autotsign',
  unsupportedGroup: 'field_group_autotempty',
  unsupportedChild: 'signature_autotchild',
}
const GROUP_TWO = ITEM.child + '-2'
const COLUMN_KEYS = [ITEM.input, ITEM.duplicate, ITEM.email, ITEM.child, GROUP_TWO, ...META_KEYS]
const COPY = {
  'zh-CN': {
    create: '创建反馈', import: '批量导入反馈', download: '下载模板', check: '检查文件',
    empty: '填写数据表是空的，请至少填写一行反馈。', confirm: '确认导入', again: '重新上传',
    errors: '下载错误明细', issueFilename: '预检错误明细.xlsx', complete: '导入完成',
    view: '查看本批反馈', filter: '已按导入批次筛选',
    issueHeaders: ['Excel 行号', '题目 / 列', '单元格位置', '原值', '填写示例', '说明'],
  },
  'zh-HK': {
    create: '建立回饋', import: '批量匯入回饋', download: '下載範本', check: '檢查檔案',
    empty: '填寫數據工作表是空的，請至少填寫一列回饋。', confirm: '確認匯入', again: '重新上載',
    errors: '下載錯誤明細', issueFilename: '預檢錯誤明細.xlsx', complete: '匯入完成',
    view: '查看本批回饋', filter: '已按匯入批次篩選',
    issueHeaders: ['Excel 列號', '題目 / 欄', '儲存格位置', '原值', '填寫示例', '說明'],
  },
  'en-US': {
    create: 'Create Feedback', import: 'Bulk import feedback', download: 'Download template', check: 'Check file',
    empty: 'The Responses sheet is empty. Please enter at least one row of feedback.', confirm: 'Confirm import',
    again: 'Upload again', errors: 'Download error details', issueFilename: 'Precheck error details.xlsx',
    complete: 'Import complete', view: 'View batch feedback', filter: 'Filtered by import batch',
    issueHeaders: ['Excel row', 'Question / column', 'Cell location', 'Original value', 'Example input', 'Explanation'],
  },
}
const SHEETS_AND_SUFFIX = [
  { names: ['填写数据', '填写说明'], suffix: '批量导入反馈模板' },
  { names: ['填寫數據', '填寫說明'], suffix: '批量匯入回覆範本' },
  { names: ['Responses', 'Instructions'], suffix: 'Bulk Feedback Import Template' },
]
const CHANGED_TEMPLATE_MESSAGES = [
  '模板列结构已变更，请下载当前模板并重新上传。',
  '範本欄位結構已更改，請下載現有範本並重新上載。',
  'The template columns have changed. Download the current template and upload it again.',
  'form.submission.import.workbook.changed_template',
]

function fixtureItems() {
  const repeated = { allow_add_item: { enabled: 1, min: 1, max: 2 } }
  return [
    { item_key: ITEM.input, type_code: 'input', label: '历史反馈内容', required: true },
    { item_key: ITEM.duplicate, type_code: 'input', label: '历史反馈内容', required: true },
    { item_key: ITEM.email, type_code: 'email', label: '历史反馈邮箱', required: true,
      rule_config: { regex_format: { enabled: 1, regex: 'email', selected: 'email', default: 'email' } } },
    { item_key: ITEM.group, type_code: 'field_group', label: '历史反馈明细', common_config: repeated },
    { item_key: ITEM.child, type_code: 'input', label: '明细内容', required: true, group_code: ITEM.group },
    { item_key: ITEM.upload, type_code: 'file_upload', label: '必填附件', required: true },
    { item_key: ITEM.image, type_code: 'image_upload', label: '必填图片', required: true },
    { item_key: ITEM.signature, type_code: 'signature', label: '必填签名', required: true },
    { item_key: ITEM.unsupportedGroup, type_code: 'field_group', label: '仅附件题组', common_config: repeated },
    { item_key: ITEM.unsupportedChild, type_code: 'signature', label: '题组必填签名', required: true,
      group_code: ITEM.unsupportedGroup },
  ]
}

function responseMatches(response, url, method, checkQuery = () => true) {
  const actual = new URL(response.url())
  return response.request().method() === method
    && actual.origin === url.origin && actual.pathname === url.pathname && checkQuery(actual.searchParams)
}

async function businessData(response, label) {
  const body = await response.json()
  expect(response.ok(), label + ' HTTP 应成功').toBe(true)
  expect(body.code, label + '业务码应为 0').toBe(0)
  flowExpect(response.ok() && body.code === 0 && body.data != null, label + '应返回成功数据').toBe(true)
  return body.data
}

function rowText(worksheet, row) {
  return worksheet.getRow(row).values.slice(1).map(value => value == null ? '' : String(value))
}

async function readWorkbook(data) {
  flowExpect(data.length <= 5 * 1024 * 1024, '下载工作簿应在 5 MB 内').toBe(true)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(data)
  return workbook
}

function verifyTemplate(workbook, filename, title) {
  const names = workbook.worksheets.map(worksheet => worksheet.name)
  const definition = SHEETS_AND_SUFFIX.find(({ names: expected }) => expected.every((name, i) => names[i] === name))
  flowExpect(Boolean(definition) && names.length === 2, '模板应依次包含填写数据和填写说明两张工作表').toBe(true)
  const [data, instructions] = workbook.worksheets
  expect(filename, '模板文件名应由表单标题和本地化后缀组成').toBe(title + '-' + definition.suffix + '.xlsx')
  expect(data.getRow(2).hidden, '数据表第二行列标识应隐藏').toBe(true)
  const keys = rowText(data, 2)
  expect(keys, '模板应按发布顺序展开重复题组及保留系统列，省略不支持的题型').toEqual(COLUMN_KEYS)
  flowExpect(keys, '后续填表依赖完整的模板列标识').toEqual(COLUMN_KEYS)
  const titles = rowText(data, 1)
  expect(titles.slice(0, 5).every(value => value.startsWith('* ')), '可导入的必填题应包含星号').toBe(true)
  expect(titles.slice(0, 2), '同名必填题的表头应分别添加序号').toEqual(['* 历史反馈内容 (1)', '* 历史反馈内容 (2)'])
  expect(titles[3], '重复题组第一列应保留题组与子题标题').toMatch(/历史反馈明细.*明细内容/)
  expect(titles[4], '重复题组第二列应保留题组与子题标题').toMatch(/历史反馈明细.*明细内容/)
  expect(titles[3], '重复题组两列应通过组号区分').not.toBe(titles[4])
  expect(instructions.rowCount, '填写说明页应包含数据填写说明及题目指引').toBeGreaterThan(7)
  expect(data.rowCount, '下载模板初始应没有待导入数据').toBe(2)
  return { keys, names }
}

function workbookRow(marker, originalNumber, groupTwo, email) {
  return {
    [ITEM.input]: '历史原文-' + marker,
    [ITEM.duplicate]: '同名题答案-' + marker,
    [ITEM.email]: email,
    [ITEM.child]: '明细一-' + marker,
    ...(groupTwo ? { [GROUP_TWO]: '明细二-' + marker } : {}),
    _source_system: SOURCE,
    _original_feedback_no: originalNumber,
    _original_submitted_at: HISTORICAL_TIME,
  }
}

async function inputWorkbook(template, keys, entries) {
  const workbook = await readWorkbook(template)
  const [worksheet] = workbook.worksheets
  entries.forEach((entry, index) => {
    const row = worksheet.getRow(index + 3)
    keys.forEach((key, column) => { row.getCell(column + 1).value = entry[key] ?? null })
  })
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer())
  flowExpect(buffer.length, '生成的待导入 XLSX 应在 5 MB 限制内').toBeLessThanOrEqual(5 * 1024 * 1024)
  return buffer
}

async function issueWorkbook(page, copy, precheck, artifactWriter) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: copy.errors, exact: true }).click(),
  ])
  expect(download.suggestedFilename(), '预检问题清单的文件名应匹配后台语言').toBe(copy.issueFilename)
  const downloadPath = await download.path()
  const bytes = await readFile(downloadPath)
  const workbook = await readWorkbook(bytes)
  expect(workbook.worksheets, '预检问题清单应有一张工作表').toHaveLength(1)
  const [sheet] = workbook.worksheets
  expect(rowText(sheet, 1), '问题 XLSX 与预检页面应使用相同的六列表头').toEqual(copy.issueHeaders)
  const downloadedIssues = sheet.getSheetValues().slice(2).map((_, index) => rowText(sheet, index + 2))
  const issues = precheck.issues.map(issue => [
    String(issue.excel_row), issue.field, issue.excel_cell ?? '', issue.input_value ?? '',
    issue.example ?? '', issue.message,
  ])
  expect(downloadedIssues, '问题 XLSX 的行、题目、单元格、原值、示例和说明应逐项匹配预检结果').toEqual(issues)
  await artifactWriter?.writeFile('import-precheck-issues.xlsx', bytes, { type: 'attachment', mimeType: XLSX })
}

function verifyAnswerValues(node, expected, rowNumber) {
  const answers = []
  function collect(value) {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value.value) && value.item_key && value.type_code) {
      for (const entry of value.value) {
        answers.push({
          key: value.base_item_key ?? value.item_key,
          groupIndex: Number(value.group_index ?? entry.group_index ?? 1),
          answer: entry.answer,
        })
      }
      return
    }
    Object.values(value).forEach(collect)
  }
  collect(node)
  for (const key of [ITEM.input, ITEM.duplicate, ITEM.email, ITEM.child, GROUP_TWO]) {
    const groupNumber = key === GROUP_TWO ? 2 : 1
    const itemKey = key === GROUP_TWO ? ITEM.child : key
    const values = answers.filter(answer => answer.key === itemKey && answer.groupIndex === groupNumber)
      .map(({ answer }) => typeof answer === 'object' ? answer?.value : answer)
    expect(values, '第 ' + rowNumber + ' 行对应题目 ' + key + ' 的答案应匹配工作簿').toEqual(
      Object.hasOwn(expected, key) ? [expected[key]] : [],
    )
  }
  const unsupported = [ITEM.upload, ITEM.image, ITEM.signature, ITEM.unsupportedChild]
  expect(answers.filter(answer => unsupported.includes(answer.key) && answer.answer != null),
    '被模板省略的必填上传和签名题不应生成答案').toEqual([])
}

function verifyPrecheckIssue(precheck, keys) {
  const emailCell = String.fromCharCode(65 + keys.indexOf(ITEM.email)) + '4'
  expect(precheck, '混合工作簿应返回一个通过行、一个错误行且不可确认').toMatchObject({
    data_rows: 2, passed_rows: 1, error_rows: 1, warning_rows: 0, precheck_id: null,
  })
  flowExpect(precheck.issues.length, '预检应返回可定位的邮箱异常').toBeGreaterThan(0)
  for (const issue of precheck.issues) {
    expect(issue, '每条错误都应对应唯一故意填写错误的邮箱单元格').toMatchObject({
      excel_row: 4, field: '历史反馈邮箱', excel_cell: emailCell, input_value: INVALID_EMAIL,
      example: EMAIL_EXAMPLE, severity: 'error',
    })
    expect(issue.message, '错误说明应具备可读文本').toMatch(/\S/)
  }
  return precheck.issues
}

export async function run({ siteBaseUrl, apiBaseUrl, environmentCode, variables = {}, extraHTTPHeaders,
  ignoreHTTPSErrors = false, signal, logger = () => undefined, recordApiResponse, recordResourceResponse,
  artifactWriter }) {
  if (!supportsSubmissionWorkflow({ environmentCode, siteBaseUrl, apiBaseUrl })) {
    throw new Error('历史反馈批量导入需要 TEST、CN_PROD 或 HK_PROD 对应的同源后台 Web 与 /api 地址')
  }
  const siteOrigin = new URL(siteBaseUrl).origin
  const api = new URL(apiBaseUrl)
  const authorization = extraHTTPHeaders?.Authorization
  if (!authorization) throw new Error('历史反馈批量导入需要环境登录后的 Token')

  const adminLocale = resolveAdminLocale(variables)
  const headers = { ...extraHTTPHeaders, language: adminLocale.replace('-', '_') }
  const copy = COPY[adminLocale]
  const marker = randomUUID().slice(0, 8)
  const title = TITLE + ' ' + marker
  const browser = await launchGoogleChrome()
  const contexts = []
  const stopAbortClose = closePlaywrightOnAbort(signal, () => ({ browser }), { logger })
  let fixture
  let observer
  let page
  let waitForBatchBeforeCleanup
  const capturePage = file => artifactWriter?.captureScreenshot(page, file, {
    fullPage: true,
    mask: [page.locator('.navbar-wrap'), page.locator('input[type="password"], input[type="tel"]')],
  })
  try {
    throwIfRunAborted(signal)
    const options = { ignoreHTTPSErrors, locale: adminLocale }
    const apiContext = await browser.newContext({ ...options, extraHTTPHeaders: headers })
    contexts.push(apiContext)
    const { request } = apiContext
    fixture = await createSubmissionWorkflowFixture({
      request, environmentCode, siteBaseUrl, apiBaseUrl, title, items: fixtureItems(), headers, signal, logger,
    })
    const { formId, revisionNo } = fixture
    const submissionApiUrl = new URL(buildAdminApiPath(api.pathname, `be/form/${encodeURIComponent(formId)}/submission`), api.origin)
    const importApiUrl = new URL(submissionApiUrl.href + '/import/')
    const listUrl = new URL('/form-activity/submission/preview', siteOrigin)
    listUrl.search = new URLSearchParams({ id: formId, tab: 'reply' })
    const importUrl = new URL('/form-activity/submission/import', siteOrigin)
    importUrl.searchParams.set('id', formId)

    const context = await browser.newContext({ ...options, acceptDownloads: true, viewport: { width: 1600, height: 1000 } })
    contexts.push(context)
    await context.addInitScript(({ authorization, adminLocale, siteOrigin }) => {
      if (location.origin === siteOrigin) {
        localStorage.setItem('token', authorization)
        localStorage.setItem('arco-locale', adminLocale)
      }
    }, { authorization, adminLocale, siteOrigin })
    page = await context.newPage()
    page.setDefaultTimeout(scaleTimeout(25_000))
    page.setDefaultNavigationTimeout(scaleTimeout(40_000))
    observer = attachNetworkObserver(context, {
      onApiResponse: recordApiResponse, onResourceResponse: recordResourceResponse, initialPhase: '导入入口',
    })
    await observer.ready
    const waitForResponse = (target, method, predicate) => page.waitForResponse(
      response => responseMatches(response, target, method, predicate),
    )
    const clickAndRead = async (button, endpoint, method, label) => {
      const [response] = await Promise.all([
        waitForResponse(new URL(endpoint, importApiUrl), method),
        page.getByRole('button', { name: button, exact: true }).click(),
      ])
      return businessData(response, label)
    }
    const chooseAndCheck = async (name, buffer) => {
      const checkButton = page.getByRole('button', { name: copy.check, exact: true })
      await page.locator('input[type=file][accept=".xlsx"]').setInputFiles({ name, mimeType: XLSX, buffer })
      await flowExpect(checkButton, '已选择 XLSX 后应允许预检').toBeEnabled()
      expect(await page.getByText(name, { exact: true }).count(), '上传区应显示选择的文件名').toBeGreaterThan(0)
      return clickAndRead(copy.check, 'precheck', 'POST', '上传并预检 ' + name)
    }

    logger('info', '在独立已发布普通表单验证历史反馈导入', { formId, revisionNo })
    const [entryConfigResponse] = await Promise.all([
      waitForResponse(new URL('config', importApiUrl), 'GET'),
      page.goto(listUrl.href, { waitUntil: 'domcontentloaded' }),
    ])
    const entryConfig = await businessData(entryConfigResponse, '反馈列表读取导入资格')
    flowExpect(entryConfig.eligible, '新建普通表单应有历史反馈导入资格').toBe(true)
    const menu = page.getByRole('button', { name: copy.create, exact: true })
    await menu.click()
    const menuItem = page.getByText(copy.import, { exact: true })
    const [configResponse] = await Promise.all([
      waitForResponse(new URL('config', importApiUrl), 'GET'),
      menuItem.click(),
    ])
    await flowExpect(page, '创建反馈菜单应进入目标表单的导入页').toHaveURL(importUrl.href)
    await flowExpect(page.getByRole('heading', { name: copy.import, exact: true }), '应显示历史反馈导入页面').toBeVisible()
    const config = await businessData(configResponse, '导入页面回读发布配置')
    expect(config, '导入页应使用本次发布版本并返回联系人收录资格').toMatchObject({
      eligible: true, revision_no: revisionNo, can_collect_contacts: expect.any(Boolean),
    })
    if (environmentCode === 'CN_PROD') {
      expect(config.can_collect_contacts, '内地历史反馈导入不应支持同时收录联系人').toBe(false)
    }
    flowExpect(config.template_filename, '导入配置应返回模板文件名').toMatch(/\.xlsx$/)

    observer.setPhase('下载和解析实际模板')
    const [download, templateResponse] = await Promise.all([
      page.waitForEvent('download'),
      waitForResponse(new URL('template', importApiUrl), 'GET'),
      page.getByRole('button', { name: copy.download, exact: true }).click(),
    ])
    expect(templateResponse.ok(), '下载模板 HTTP 应成功').toBe(true)
    expect(templateResponse.headers()['content-type'], '模板接口应返回 XLSX 类型').toContain(XLSX)
    expect(download.suggestedFilename(), '浏览器的下载文件名应等于导入配置声明的文件名').toBe(config.template_filename)
    const templateBytes = await readFile(await download.path())
    const workbook = await readWorkbook(templateBytes)
    const { keys, names } = verifyTemplate(workbook, download.suggestedFilename(), title)
    await artifactWriter?.writeFile('import-template.xlsx', templateBytes, { type: 'attachment', mimeType: XLSX })

    observer.setPhase('空文件及无效行预检')
    const altered = await readWorkbook(templateBytes)
    altered.worksheets[0].getCell('A2').value = 'obsolete_item_key'
    const alteredResponse = await request.post(new URL('precheck', importApiUrl).href, { multipart: {
      file: { name: 'stale-template.xlsx', mimeType: XLSX, buffer: Buffer.from(await altered.xlsx.writeBuffer()) },
    } })
    const alteredBody = await alteredResponse.json()
    const validationMessages = [alteredBody.message, ...Object.values(alteredBody.errors ?? {}).flat()]
    expect(Number(alteredBody.code), '模板列标识不匹配时预检应被拒绝').not.toBe(0)
    expect(validationMessages.some(message => CHANGED_TEMPLATE_MESSAGES.includes(message)),
      '模板列标识不匹配时应明确提示重新下载当前模板').toBe(true)

    const empty = await chooseAndCheck('empty-import.xlsx', templateBytes)
    expect(empty, '空模板预检不应产生错误行或可确认导入凭证').toMatchObject({
      precheck_id: null, data_rows: 0, passed_rows: 0, error_rows: 0, warning_rows: 0, issues: [],
    })
    await expect(page.getByText(copy.empty, { exact: true }), '空模板的上传区应显示无数据提示').toBeVisible()
    await expect(page.getByRole('button', { name: copy.confirm, exact: true }), '空模板不可确认导入').toHaveCount(0)

    const rowOne = workbookRow(marker + '-A', 'AUTOTEST-' + marker + '-01', true, 'history-a@example.com')
    const rowTwo = workbookRow(marker + '-B', null, false, 'history-b@example.com')
    const rejectedBytes = await inputWorkbook(templateBytes, keys, [rowOne, { ...rowTwo, [ITEM.email]: INVALID_EMAIL }])
    const rejected = await chooseAndCheck('invalid-import.xlsx', rejectedBytes)
    const issues = verifyPrecheckIssue(rejected, keys)
    await expect(page.getByRole('columnheader'), '预检页面应显示六列错误明细').toHaveText(copy.issueHeaders)
    const issueRows = page.getByRole('row').filter({ has: page.getByRole('cell', { name: INVALID_EMAIL, exact: true }) })
    await expect(issueRows, '页面应显示预检接口返回的全部邮箱异常').toHaveCount(issues.length)
    for (const [index, issue] of issues.entries()) {
      await expect(issueRows.nth(index).getByRole('cell'), '错误条目 ' + (index + 1) + ' 的六列值应与预检接口一致').toHaveText([
        String(issue.excel_row), issue.field, issue.excel_cell, issue.input_value, issue.example, issue.message,
      ])
    }
    if (issues.length > 1) {
      logger('warning', '同一邮箱单元格返回多条格式提示', { cell: issues[0].excel_cell, messages: issues.map(issue => issue.message) })
      await capturePage('import-precheck-issues.png')
    }
    await expect(page.getByRole('button', { name: copy.confirm, exact: true }), '有错误行时不得确认导入').toBeDisabled()
    await issueWorkbook(page, copy, rejected, artifactWriter)
    const beforeImport = await businessData(await request.get(submissionApiUrl.href), '导入前独立读取反馈列表')
    expect(beforeImport.meta?.total, '预检及错误明细下载不应创建任何反馈').toBe(0)

    observer.setPhase('纠正错误并确认导入')
    await clickAndRead(copy.again, 'config', 'GET', '重新上传恢复导入配置')
    const acceptedFile = 'valid-history-import.xlsx'
    const approved = await chooseAndCheck(acceptedFile, await inputWorkbook(templateBytes, keys, [rowOne, rowTwo]))
    expect(approved, '修改邮箱后两行均应通过预检').toMatchObject({
      file_name: acceptedFile, data_rows: 2, passed_rows: 2, error_rows: 0, warning_rows: 0, issues: [],
      can_collect_contacts: config.can_collect_contacts,
    })
    flowExpect(approved.precheck_id, '没有错误的预检应返回可确认凭证').toMatch(UUID)
    const confirmation = { precheck_id: approved.precheck_id, collect_contacts: false }
    const batchUrl = new URL('batches/' + approved.precheck_id, importApiUrl)
    const readBatch = async () => businessData(await request.get(batchUrl.href), '回读导入批次')
    const waitForBatch = async () => {
      let finalBatch
      await flowExpect.poll(async () => {
        finalBatch = await readBatch()
        return finalBatch.pending_count
      }, { timeout: scaleTimeout(45_000), intervals: [500, 1_000, 2_000],
        message: '批次应完成全部历史反馈的写入',
      }).toBe(0)
      return finalBatch
    }
    const browserConfirmUrl = new URL('confirm', importApiUrl)
    const [confirmResponse] = await Promise.all([
      waitForResponse(browserConfirmUrl, 'POST'),
      page.getByRole('button', { name: copy.confirm, exact: true }).click(),
    ])
    const initialBatch = await businessData(confirmResponse, '页面确认历史反馈导入')
    expect(confirmResponse.request().postDataJSON(), '确认请求应携带本次预检凭证及不收录联系人的设置').toEqual(confirmation)
    flowExpect(initialBatch.batch_id, '创建的批次必须属于本次预检').toBe(approved.precheck_id)
    waitForBatchBeforeCleanup = waitForBatch
    const finalBatch = await waitForBatch()
    waitForBatchBeforeCleanup = undefined
    expect(finalBatch, '后台批次状态应为 2 成功、0 失败、0 待处理').toMatchObject({
      batch_id: approved.precheck_id, file_name: acceptedFile, success_count: 2, failed_count: 0,
      pending_count: 0, contact_failed_count: 0, contact_pending_count: 0,
    })
    expect(finalBatch.rows.map(({ excel_row, status, contact_status, source_system,
      original_feedback_no, original_submitted_at }) => ({ excel_row, status, contact_status, source_system,
      original_feedback_no, original_submitted_at })), '批次应分别保留每行的历史元信息和联系人状态').toEqual([
      { excel_row: 3, status: 'success', contact_status: 'skipped', source_system: SOURCE,
        original_feedback_no: rowOne._original_feedback_no, original_submitted_at: HISTORICAL_TIME },
      { excel_row: 4, status: 'success', contact_status: 'skipped', source_system: SOURCE,
        original_feedback_no: null, original_submitted_at: HISTORICAL_TIME },
    ])
    expect(finalBatch.batch_no, '批次应有可用于页面显示的导入编号').toMatch(/^IMP-\d{8}-\d+$/)
    importUrl.searchParams.set('batch_id', finalBatch.batch_id)
    await expect(page, '确认导入后应使用该批次专属结果地址').toHaveURL(importUrl.href)
    await expect(page.getByRole('heading', { name: copy.complete, exact: true }), '页面应进入导入完成状态').toBeVisible()
    const resultTable = page.locator('.feedback-import-result-table')
    await expect(resultTable.getByRole('row'), '结果页面应呈现两条批次写入明细').toHaveCount(3)
    await expect(resultTable.getByRole('row').nth(1), '第一行结果应显示历史值与原提交时间').toContainText(rowOne[ITEM.input])
    await expect(resultTable.getByRole('row').nth(1), '第一行结果应显示来源系统及原反馈编号').toContainText(SOURCE + '/' + rowOne._original_feedback_no)
    await expect(resultTable.getByRole('row').nth(2), '第二行结果应显示第二份反馈内容').toContainText(rowTwo[ITEM.input])
    await capturePage('import-batch-complete.png')

    observer.setPhase('批次筛选、回读和幂等')
    const [filteredResponse] = await Promise.all([
      waitForResponse(submissionApiUrl, 'GET', query => (
        query.get('import_batch_id') === finalBatch.batch_id || query.get('filter[import_batch_id]') === finalBatch.batch_id
      )),
      page.getByRole('button', { name: copy.view, exact: true }).click(),
    ])
    const filtered = await businessData(filteredResponse, '反馈列表按本批号查询')
    listUrl.searchParams.set('import_batch_id', finalBatch.batch_id)
    await expect(page, '从结果页进入列表应保留本批号筛选').toHaveURL(listUrl.href)
    await expect(page.getByText(copy.filter, { exact: true }), '反馈列表应显示批次已筛选提示').toBeVisible()
    flowExpect(filtered.list, '批次筛选应只返回本次两条反馈').toHaveLength(2)
    const submissionIds = filtered.list.map(row => String(row.id))
    expect(new Set(submissionIds).size, '批次筛选应返回两个不同的提报 ID').toBe(2)
    for (const entry of filtered.list) {
      const detailId = String(entry.id)
      flowExpect(detailId, '回读详情前应取得有效反馈 ID').toMatch(/^[a-zA-Z0-9_-]+$/)
      const data = await businessData(await request.get(submissionApiUrl.href + '/' + encodeURIComponent(detailId)),
        '独立读取批次内提报详情')
      const submission = data.submission ?? data
      expect(submission.id, '回读详情应匹配过滤列表中的反馈 ID').toBe(entry.id)
      expect(submission.form_id, '回读详情应属于本次创建的表单').toBe(formId)
      expect(submission.import_batch_id, '回读详情应保存导入批次标识').toBe(finalBatch.batch_id)
      expect(submission.import_batch_no, '回读详情应保存导入批次号').toBe(finalBatch.batch_no)
      expect(submission.import_source_system, '回读详情应保存原始来源系统').toBe(SOURCE)
      expect(submission.original_submitted_at, '详情应保留历史提交时间').toBe(HISTORICAL_TIME)
      expect(submission.created_at, '实际写入时间应与历史提交时间分别保存').not.toBe(HISTORICAL_TIME)
      const row = submission.original_feedback_no === rowOne._original_feedback_no ? rowOne : rowTwo
      expect(submission.original_feedback_no ?? null, '详情应区分原编号填写与留空的两行').toBe(row._original_feedback_no)
      verifyAnswerValues(data, row, row === rowOne ? 3 : 4)
    }

    const repeated = await businessData(await request.post(browserConfirmUrl.href, { data: confirmation }), '重放同一预检确认')
    expect(repeated.batch_id, '重复确认应返回同一批次').toBe(finalBatch.batch_id)
    expect(repeated.success_count, '重复确认不得重复写入有编号行或无编号行').toBe(2)
    const duplicated = await businessData(await request.post(new URL('precheck', importApiUrl).href, { multipart: {
      file: { name: 'duplicate-import.xlsx', mimeType: XLSX, buffer: await inputWorkbook(templateBytes, keys, [rowOne]) },
    } }), '重新上传已有历史编号进行预检')
    expect(duplicated, '同表单来源系统和原反馈编号组合重复时应阻止新批次').toMatchObject({
      data_rows: 1, passed_rows: 0, error_rows: 1, precheck_id: null,
    })
    const duplicateCell = String.fromCharCode(65 + keys.indexOf('_original_feedback_no')) + '3'
    expect(duplicated.issues, '判重错误应指回原反馈编号单元格及原值').toEqual([
      expect.objectContaining({ severity: 'error', excel_cell: duplicateCell, input_value: rowOne._original_feedback_no }),
    ])
    const afterDuplicates = await businessData(await request.get(submissionApiUrl.href), '幂等和判重复核列表')
    expect(afterDuplicates.list.map(item => String(item.id)).sort(),
      '幂等与判重复核后应保留同一组两条记录').toEqual(submissionIds.slice().sort())

    const result = { formId, revisionNo, sheetNames: names, batchId: finalBatch.batch_id, batchNo: finalBatch.batch_no,
      submissionIds, validRows: 2, rejectedRows: 1, rejectedIssueCount: issues.length, verifiedIdempotent: true }
    await artifactWriter?.writeFile('history-import-report.json', JSON.stringify(result, null, 2),
      { encoding: 'utf8', type: 'attachment', mimeType: 'application/json' })
    logger('success', '历史反馈模板、预检、批次写入、答卷回读和幂等检查完成', result)
    return result
  } catch (error) {
    if (page && !page.isClosed() && artifactWriter) {
      await capturePage('import-failure.png').catch(() => undefined)
    }
    throw error
  } finally {
    try {
      if (!signal?.aborted) {
        if (waitForBatchBeforeCleanup) {
          await waitForBatchBeforeCleanup().catch(() => {
            logger('warning', '导入批次未能在清理前确认终态', { formId: fixture.formId })
          })
        }
        if (fixture) await fixture.dispose()
      }
    } finally {
      await observer?.stop()
      const aborted = await stopAbortClose()
      if (!aborted) {
        await Promise.allSettled(contexts.map(context => context.close()))
        await browser.close()
      }
    }
  }
}
