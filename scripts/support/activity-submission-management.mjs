import { assertPublishedFormContract, assertSubmissionPayload, createTestData, createUploadFixtures,
  fieldCard, parseSubmissionRequestPayload } from '../form-lpxavn-submit.ui.spec.mjs'
import { fillAllFields, inspectCreateResponse, isSubmissionCreateMutation, normalizeAdminFormPayload } from '../form-submission-reply-create.ui.spec.mjs'
import { assertSubmissionAnswersPreserved, inspectMutationResponse, isSubmissionMutation,
  submissionAnswerSnapshot } from '../form-submission-reply-edit.ui.spec.mjs'
import { throwIfRunAborted } from '../playwright-run-control.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { assertSupplementPayload, fillChoiceSupplements } from './form-public-enhancements.mjs'
import { assertSubmissionScore, expectedSubmissionScore } from './form-scoring.mjs'
import { expect } from './recorded-expect.mjs'
import { assertDetailChoiceSupplements } from './submission-detail-fields.mjs'
import { editChoiceSupplements, expectedSupplementEditSnapshot, readPublicChoiceStock } from './submission-management-enhancements.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'

async function openCreateMenu({ page, siteBaseUrl, activity, read }) {
  const { formId, title, revisionNo } = activity
  const config = await read('/submission/import/config')
  expect(config.eligible, '活动无历史反馈导入资格').toBe(false)
  expect(config.can_collect_contacts, '活动历史反馈导入禁止收录联系人').toBe(false)
  expect(Number(config.revision_no), '导入资格应按本次活动的发布版本判断').toBe(revisionNo)
  const preview = new URL(`/form-activity/submission/preview?id=${formId}`, siteBaseUrl)
  if (page.url() !== preview.href) await page.goto(preview.href, { waitUntil: 'domcontentloaded' })
  await flowExpect(page.locator('.info-card__title'), '操作前核对活动标题').toHaveText(title, { timeout: scaleTimeout(45000) })
  await clickWhenReady(page.locator('.info-card__create-submission-btn'))
  const menu = page.locator('.arco-dropdown-option:visible')
  const create = menu.filter({ hasText: /创建单次反馈|建立單次回饋|Create Single Feedback/i })
  await flowExpect(create, '活动提供手动单次提报入口').toBeVisible()
  await expect(menu.filter({ hasText: /批量导入反馈|批量匯入回饋|Bulk import feedback/i }), '活动后台应隐藏批量导入反馈入口').toHaveCount(0)
  return create
}

async function createManualSubmission(context, create, manualName, requestCounts) {
  const { activity, form, page, read, siteBaseUrl, apiBaseUrl, signal, logger, artifactWriter, options } = context
  const { formId, title } = activity
  const api = new URL(apiBaseUrl)
  const createUrl = new URL(`/form-activity/submission/preview/reply/create?fid=${formId}`, siteBaseUrl)
  const [config] = await Promise.all([
    page.waitForResponse(response => {
      const target = new URL(response.url())
      return target.origin === api.origin && response.request().method() === 'GET' && target.pathname.endsWith(`/be/form/${formId}`)
    }),
    clickWhenReady(create),
  ])
  await flowExpect(page, '手动创建页必须指向本次活动').toHaveURL(createUrl.href)
  await flowExpect(page.locator('.reply-detail-page__summary-title'), '代填页应显示活动名称').toHaveText(title, { timeout: scaleTimeout(45000) })
  const contract = assertPublishedFormContract(normalizeAdminFormPayload(await config.json()), formId, form,
    { environmentCode: options.environmentCode, activity })
  const { fieldKeys, optionValues } = contract
  const fields = form.items.filter(item => item.item_kind !== 'system'
    && !['page', 'divider', 'description', 'field_group'].includes(item.type_code))
  const submit = page.locator('.reply-detail-page__main-actions--create .arco-btn-primary')
  await flowExpect(submit, '管理员提报应提供可用的创建按钮').toBeEnabled()
  await expect(page.locator('form-renderer[admin-create-submission]'), '手动提报使用管理员创建模式').toHaveCount(1)
  await expect(page.locator('[data-field-key]'), '活动代填单页应包含全部可作答题').toHaveCount(fields.length)
  for (const item of fields.filter(item => !item.group_code)) {
    const title = fieldCard(page, item.item_key).locator('.fb-runtime-field-heading').first()
    await expect(title, `代填页 ${item.item_key} 题目标题与发布配置一致`).toHaveText(item.label)
  }
  await clickWhenReady(submit)
  await expect(fieldCard(page, fieldKeys.username).locator('.fb-runtime-field-error'), '空白代填提示姓名必填').toBeVisible()
  await expect(fieldCard(page, fieldKeys.gender).locator('.fb-runtime-field-error'), '空白代填提示性别必填').toBeVisible()
  await expect(page, '必填校验失败应保留代填页面').toHaveURL(createUrl.href)
  flowExpect(requestCounts.creates, '必填校验必须在提交前拦截').toBe(0)
  const data = createTestData()
  data.username = manualName
  data.nameTitle = Object.keys(optionValues.nameTitle)[0]
  data.radio = Object.keys(optionValues.radio)[1]
  data.radioIndex = 1
  data.checkbox = Object.keys(optionValues.checkbox)
  data.select = Object.keys(optionValues.select)[1]
  const ranking = Object.keys(optionValues.ranking)
  data.ranking = [ranking[1], ranking[0], ranking[2]]
  const fixtures = await createUploadFixtures(data.runId, artifactWriter)
  await fillAllFields(page, fieldKeys, data, fixtures, logger, optionValues.radio, form)
  const enhancements = form.settings.enhancements
  const supplements = await fillChoiceSupplements(page, enhancements, { prefix: '管理员补充' })
  flowExpect(requestCounts.creates, '完成代填前不得提前创建答卷').toBe(0)
  throwIfRunAborted(signal)
  const [response] = await Promise.all([
    page.waitForResponse(res => isSubmissionCreateMutation(res, { formId, origin: api.origin, apiPathPrefix: api.pathname })),
    clickWhenReady(submit),
  ])
  const { body, succeeded, submissionId } = await inspectCreateResponse(response)
  flowExpect(succeeded, `本次代填必须创建成功，业务码 ${body?.code}`).toBe(true)
  expect(body.data.form_id, '代填结果应属于当前活动').toBe(formId)
  expect(body.data.source, '代填提交来源应为管理端').toBe('admin')
  expect(body.data.submission_status, '免费活动代填后报名成功').toBe('enrolled_success')
  expect(body.data.result_token, '后台代填不签发公开端凭证').toBeUndefined()
  const payload = parseSubmissionRequestPayload(response.request())
  assertSubmissionPayload(payload, data, contract)
  assertSupplementPayload(payload.answers, supplements)
  const score = expectedSubmissionScore(enhancements?.choices, payload.answers)
  assertSubmissionScore(body.data, score, '活动后台代填')
  const detailUrl = new URL(`/form-activity/submission/preview/reply/${submissionId}?fid=${formId}`, siteBaseUrl)
  await flowExpect(page, '创建后转到本次代填详情').toHaveURL(detailUrl.href)
  const detail = await read(`/submission/${submissionId}`)
  assertSubmissionScore(detail.submission, score, '活动后台代填详情')
  expect(detail.submission.source, '后台详情应记录管理员来源').toBe('admin')
  expect(detail.submission.operator_id, '后台详情应记录代填人').toBeTruthy()
  for (const field of fields) {
    const item = detail.items.find(item => item.item_key === field.item_key)
    expect(item?.value, `代填答卷保存 ${field.label} (${field.item_key})`).toHaveLength(1)
  }
  const people = await read('/activity/enrollment?per_page=100')
  const added = people.list.filter(person => person.form_submission_id === submissionId)
  expect(added.map(person => person.name).sort(), '管理端代填应为本人和题组联系人各创建一条报名').toEqual([manualName, data.groupUsername].sort())
  for (const person of added) expect(person.status, '代填报名初始状态为成功').toBe('success')
  return submissionId
}

async function editSubmission(context, submissionId, detail, requestCounts) {
  const { activity, page, siteBaseUrl, apiBaseUrl, signal, read } = context
  const { formId } = activity
  const detailUrl = new URL(`/form-activity/submission/preview/reply/${submissionId}?fid=${formId}`, siteBaseUrl)
  if (page.url() !== detailUrl.href) await page.goto(detailUrl.href, { waitUntil: 'domcontentloaded' })
  await flowExpect(page.locator('.reply-detail-page__summary-title'), '编辑前验证活动名称').toHaveText(activity.title, { timeout: scaleTimeout(45000) })
  const identity = { formId, submissionId, origin: new URL(apiBaseUrl).origin }
  const snapshot = data => submissionAnswerSnapshot({ code: 0, data }, identity)
  const before = snapshot(detail)
  const supplements = Object.fromEntries(before.items.flatMap(item => {
    const selected = item.value?.[0]?.answer?.supplements
    return selected && Object.keys(selected).length ? [[item.item_key, selected]] : []
  }))
  flowExpect(Object.keys(supplements).length, '编辑前应取得已保存的补充文字').toBeGreaterThan(0)
  const edit = page.locator('.reply-detail-page__main-action')
  await flowExpect(edit, '有权限的管理员可以编辑报名答卷').toBeVisible({ timeout: scaleTimeout(30000) })
  await assertDetailChoiceSupplements(page, detail.items, supplements)
  await clickWhenReady(edit)
  const submit = page.locator('.reply-detail-page__main-actions .arco-btn-primary')
  await flowExpect(submit, '活动答卷应进入编辑态').toBeEnabled()
  await flowExpect(page.locator('[data-choice-supplement] input:visible').first(), '原补充文字控件应已挂载').toBeVisible()
  await waitForUiReady(page)
  // 真实修改放在独立代填样本，公开答卷保留供后续取消、重报及重试时核对。
  const edited = detail.submission.source === 'admin'
    ? await editChoiceSupplements(page, before, supplements) : supplements
  const expected = expectedSupplementEditSnapshot(before, edited)
  throwIfRunAborted(signal)
  flowExpect(requestCounts.updates, '编辑提交前不得提前更新').toBe(0)
  const [response] = await Promise.all([
    page.waitForResponse(res => isSubmissionMutation(res, identity)),
    clickWhenReady(submit),
  ])
  const { body, succeeded } = await inspectMutationResponse(response)
  flowExpect(succeeded, `活动提报编辑应成功，业务码 ${body?.code}`).toBe(true)
  expect(body.data.submission_id, '修改应返回原答卷 ID').toBe(submissionId)
  expect(body.data.form_id, '修改应返回原报名表 ID').toBe(formId)
  expect(body.data.total_score, '修改补充文字保持原得分').toBe(detail.submission.total_score)
  const payload = parseSubmissionRequestPayload(response.request())
  for (const [key, values] of Object.entries(edited)) {
    expect(payload.answers[key]?.supplements, `修改请求中 ${key} 的补充内容`).toEqual(values)
  }
  await flowExpect(edit, '修改成功后回到详情').toBeVisible()
  await assertDetailChoiceSupplements(page, detail.items, edited)
  await waitForUiReady(page)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await flowExpect(page, '刷新后保留活动答卷身份').toHaveURL(detailUrl.href)
  await flowExpect(edit, '刷新后答卷已恢复详情态').toBeVisible({ timeout: scaleTimeout(30000) })
  await assertDetailChoiceSupplements(page, detail.items, edited)
  const after = await read(`/submission/${submissionId}`)
  const saved = snapshot(after)
  // 新提交的设备信息可能在首次读取后才解析完成。只允许空值补齐，已保存的值仍须一致。
  for (const item of expected.items) {
    if (item.item_kind !== 'system' || !['browser', 'device', 'os'].includes(item.item_key) || item.value?.length !== 0) continue
    const value = saved.items.find(current => current.item_key === item.item_key)?.value
    if (value?.length === 1 && value[0].answer_item_key === item.item_key && typeof value[0].answer === 'string' && value[0].answer.trim()) {
      item.value = value
    }
  }
  assertSubmissionAnswersPreserved(expected, saved)
  expect(after.submission.total_score, '修改后重新查询答卷应保留得分').toBe(detail.submission.total_score)
  return edited
}

export async function manageActivitySubmissions(context) {
  const { activity, enrollment, page, browser, siteBaseUrl, options, read, logger } = context
  const { formId } = activity
  const stock = () => readPublicChoiceStock(browser, { siteBaseUrl, formId,
    ignoreHTTPSErrors: options.ignoreHTTPSErrors, recordApiResponse: options.recordApiResponse })
  const [beforeStock, beforeCount] = await Promise.all([stock(), read('')])
  const create = await openCreateMenu(context)
  const requestCounts = { creates: 0, updates: 0 }
  const api = new URL(context.apiBaseUrl)
  const pathPrefix = `${api.pathname.replace(/\/$/, '')}/be/form/${formId}/submission`
  const record = request => {
    const { origin, pathname: path } = new URL(request.url())
    if (origin !== api.origin) return
    if (request.method() === 'POST' && path === pathPrefix) requestCounts.creates++
    if (request.method() === 'PUT' && path.startsWith(`${pathPrefix}/`)) requestCounts.updates++
  }
  page.on('request', record)
  try {
    // 以本次公开答卷标记管理员样本，失败重跑时复用已创建的答卷。
    const manualName = `代填${enrollment.submissionId}`
    const manual = !activity.payment && activity.enrollmentType === 'multiple'
    let submissionId = enrollment.submissionId
    let created = false
    if (manual) {
      const people = await read('/activity/enrollment?per_page=100')
      const matches = people.list.filter(row => row.name === manualName)
      flowExpect(matches.length, '同一公开提交至多对应一个管理员代填样本').toBeLessThanOrEqual(1)
      submissionId = matches[0]?.form_submission_id
      if (!submissionId) {
        logger('info', '正在通过后台创建一份全题型活动提报')
        submissionId = await createManualSubmission(context, create, manualName, requestCounts)
        created = true
      }
    }
    if (!created) await page.keyboard.press('Escape')
    const detail = await read(`/submission/${submissionId}`)
    if (manual) {
      const primary = detail.items.find(item => item.item_key === context.form.fieldKeys.username)
      flowExpect(primary?.value?.[0]?.answer?.name_zh, '管理员代填应属于这次公开提报的独立样本').toBe(manualName)
    }
    flowExpect(detail.submission.source, '仅编辑本轮指定来源的报名答卷').toBe(manual ? 'admin' : 'client')
    const edited = await editSubmission(context, submissionId, detail, requestCounts)
    expect(requestCounts, '创建与编辑仅提交对应的一次请求').toEqual({ creates: Number(created), updates: 1 })
    const [afterStock, afterCount, people] = await Promise.all([stock(), read(''), read('/activity/enrollment?per_page=100')])
    expect(afterStock, '后台代填及补充文字编辑保留公开选择题库存').toEqual(beforeStock)
    const used = Number(afterCount.form.submission_count)
    expect(used, '后台统计累计管理员新增人数，编辑及重跑保持原人数').toBe(Number(beforeCount.form.submission_count) + (created ? 2 : 0))
    const enrollmentIds = people.list.filter(row => row.form_submission_id === submissionId).map(row => row.id)
    expect(enrollmentIds, '编辑后答卷与原报名者关联应完整').toHaveLength(manual ? 2 : context.names.length)
    logger('success', '活动历史导入限制、手动提报入口与编辑持久化已校验', { submissionId, created })
    return { importEligible: false, created, submissionId, enrollmentIds, used, choiceSupplements: edited }
  } finally {
    page.off('request', record)
  }
}
