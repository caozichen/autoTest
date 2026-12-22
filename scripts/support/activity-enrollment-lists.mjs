import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'
import { assertSubmissionScore } from './form-scoring.mjs'
import { assertDetailAutoNumber, assertDetailChoiceSupplements, detailFieldRows, inspectDetailSections } from './submission-detail-fields.mjs'
import { inspectPublishedVisibility } from './submission-history-visibility.mjs'
import { assertActivityFeedback, checkActivityAuditAction, checkActivityAuditTab } from './activity-audit.mjs'
import { assertSortedRows, assertTotalScoreVisibility, submissionSortFields, SUBMISSION_TIME_VALUE_SELECTOR, TOTAL_SCORE_LABEL } from './submission-management-enhancements.mjs'
import { createFuzzyProbe } from '../form-submission-list-check.ui.spec.mjs'

const VIEW = /^(查看|檢視|View)$/i
const CANCEL = /^(取消参加|取消參加|Cancel participation)$/i
const QUERY = /^(查询|查詢|搜索|搜尋|Search|Query)$/i
const RESET = /^(重置|重设|重設|Reset)$/i
const ENROLLMENTS = '/activity/enrollment'
const SUBMISSIONS = '/submission'

function tableRows(page) {
  return page.locator('main table tbody tr.arco-table-tr').filter({ has: page.locator('td:nth-child(2)') })
}

function tab(page, title) {
  return page.locator('.arco-tabs-tab:visible').filter({ hasText: title })
}

async function observeAction({ page, apiBaseUrl, activity }, path, action, method = 'GET') {
  const target = new URL(`${apiBaseUrl.replace(/\/$/, '')}/be/form/${activity.formId}${path}`)
  const [response] = await Promise.all([
    page.waitForResponse(candidate => {
      const url = new URL(candidate.url())
      return candidate.request().method() === method && url.origin === target.origin && url.pathname === target.pathname
    }, { timeout: scaleTimeout(30_000) }),
    action(),
  ])
  const body = await response.json()
  expect(response.ok(), `后台 ${method} ${path} HTTP 成功`).toBe(true)
  expect(Number(body.code), `后台 ${method} ${path} 业务码`).toBe(0)
  flowExpect(response.ok() && Number(body.code) === 0, `后台 ${path} 必须成功后再操作`).toBe(true)
  await waitForUiReady(page)
  return { data: body.data, query: new URL(response.url()).searchParams, request: response.request() }
}

async function openList(context) {
  const { page, siteBaseUrl, activity } = context
  const url = new URL('/form-activity/submission/preview', siteBaseUrl)
  url.searchParams.set('id', activity.formId)
  const { data } = await observeAction(context, SUBMISSIONS, () => page.goto(url.href, { waitUntil: 'domcontentloaded' }))
  await expect(page.locator('.info-card__title'), '报名后台显示本次活动标题').toHaveText(activity.title)
  await expect(tab(page, /反馈记录|回饋記錄|Feedback Records/i), '反馈记录页签数量').toContainText(`(${data.meta.total})`)
  return data
}

async function openRegistrants(context) {
  const { page } = context
  const registrants = tab(page, /报名者详情|報名者詳情|Registrant Details/i)
  const { data } = await observeAction(context, ENROLLMENTS, () => clickWhenReady(registrants))
  await expect(registrants, '报名者页签数量应与报名记录总数相符').toContainText(`(${data.meta.total})`)
  return data
}

async function filterList(context, path, button, key, value) {
  const { data, query } = await observeAction(context, path, () => clickWhenReady(button))
  const filters = [...query.entries()].filter(([name]) => name.startsWith('filter['))
  if (key) {
    expect(filters.length, `${key} 筛选请求带上查询条件`).toBeGreaterThan(0)
    for (const [name, actual] of filters) {
      expect(name.replace(/\[\d*\]$/, ''), `${key} 检索条件独立生效`).toBe(`filter[${key}]`)
      expect(actual, `${key} 检索值`).toBe(value)
    }
  } else {
    expect(filters, '重置后移除所有查询条件').toEqual([])
  }
  expect(Number(query.get('page')), '检索后从第一页开始').toBe(1)
  if (data.list.length) await expect(tableRows(context.page), '页面行数应与检索结果一致').toHaveCount(data.list.length)
  else await expect(tableRows(context.page), '无命中时应清空已有数据行').toHaveCount(0)
  return data
}

function filterButton(page, pattern) {
  return page.locator('main .custom-filter:visible').getByRole('button', { name: pattern })
}

async function checkSubmissionFilters(context) {
  const { page, form, answer, enrollment } = context
  // 付款活动的默认列由付款方式和订单号占用，单行文本需要通过详情校验。
  const fields = ['username', 'mobile', 'email']
  if (!context.activity.payment) fields.push('input')
  for (const field of fields) {
    const item = answer.items.find(i => i.item_key === form.fieldKeys[field])
    const value = item.value[0].answer
    const text = field === 'username' ? value.name_zh : field === 'mobile' ? value.mobile : value
    const input = page.locator('main .filter-card-field').filter({ has: page.getByText(item.label, { exact: true }) }).locator('input')
    const probe = createFuzzyProbe(text)
    await input.fill(probe)
    const result = await filterList(context, SUBMISSIONS, filterButton(page, QUERY), item.item_key, probe)
    expect(result.list.map(row => row.id), `${item.label} 模糊搜索命中本次答卷`).toContain(enrollment.submissionId)
    if (field === 'username') {
      const missing = `missing_${enrollment.submissionId}`
      await input.fill(missing)
      const empty = await filterList(context, SUBMISSIONS, filterButton(page, QUERY), item.item_key, missing)
      expect(empty.meta.total, '不存在的姓名应返回零条答卷').toBe(0)
    }
    await filterList(context, SUBMISSIONS, filterButton(page, RESET))
  }
}

async function checkSorting(context, list) {
  const { page, assertions } = context
  const includeScores = assertions.totalScore != null
  const sortFields = submissionSortFields(list, includeScores)
  if (list.show_total_score !== undefined || includeScores) {
    await assertTotalScoreVisibility(page.locator('main thead th .arco-table-th-title'), list.show_total_score ?? true, '活动反馈列表')
  }
  for (const [field, title] of [['created_at', /^(填报时间|填報時間|Submitted At)$/i], ['total_score', TOTAL_SCORE_LABEL]]) {
    const header = page.locator('main thead th').filter({ has: page.locator('.arco-table-th-title').filter({ hasText: title }) })
    if (!sortFields.includes(field)) {
      if (Array.isArray(list.sort_fields) && !list.sort_fields.includes(field)) {
        await flowExpect(header.locator('.arco-table-cell-with-sorter'), `${field} 无排序权限时应隐藏排序入口`).toHaveCount(0)
      }
      continue
    }
    await flowExpect(header, `${field} 排序列应可见`).toBeVisible()
    const column = await header.evaluate(cell => cell.cellIndex)
    for (const sort of [field, `-${field}`, '']) {
      const { data, query } = await observeAction(context, SUBMISSIONS, () => clickWhenReady(header.locator('.arco-table-cell-with-sorter')))
      expect(query.get('sort') ?? '', `${field} 排序请求应按升序、降序、还原切换`).toBe(sort)
      if (sort && data.list.length > 1) assertSortedRows(data.list, field, sort.startsWith('-'))
      for (const [index, entry] of data.list.entries()) {
        const cell = tableRows(page).nth(index).locator('td').nth(column)
        const display = field === 'created_at' ? cell.locator(SUBMISSION_TIME_VALUE_SELECTOR) : cell
        await expect(display, `${field} 排序后第 ${index + 1} 行显示值`).toHaveText(entry[field] ?? /未计分|未計分|Not scored/i)
      }
    }
  }
}

async function checkMatrix(page, cell, item, answer) {
  await clickWhenReady(cell.locator('.reply-kv__matrix-view'))
  const modal = page.locator('.arco-modal:visible').filter({ has: page.locator('.reply-kv__matrix-html--modal') })
  const columns = item.option.dimensions ?? item.option.choices
  const rows = modal.locator('tbody tr')
  await expect(modal.locator('thead th').filter({ hasText: /\S/ }), `${item.label} 列名`).toHaveText(columns.map(col => col.name))
  await expect(rows, `${item.label} 题目数量`).toHaveCount(item.option.statements.length)
  for (const [index, statement] of item.option.statements.entries()) {
    const values = answer[statement.item_key]
    const expected = columns.map(({ value }) => {
      if (item.type_code === 'matrix') return values[value]
      return values.includes(value) ? '✓' : ''
    })
    await expect(rows.nth(index).locator('th'), `${item.label} 第 ${index + 1} 行标题`).toHaveText(statement.label)
    await expect(rows.nth(index).locator('td'), `${item.label} 第 ${index + 1} 行答案`).toHaveText(expected)
  }
  await clickWhenReady(modal.locator('.arco-modal-close-btn'))
  await flowExpect(modal).toBeHidden()
}

function selectedPath(choices, selected) {
  for (const choice of choices) {
    if (choice.value === selected) return [choice.name]
    const children = selectedPath(choice.sub_choices ?? [], selected)
    if (children) return [choice.name, ...children]
  }
}

async function checkAnswer(page, scope, item) {
  const entry = item.value[0]
  const identity = { groupCode: item.group_code, groupIndex: entry.group_index ?? 1 }
  const row = await detailFieldRows(page, item.label, { scope, identity })
  const value = row.locator('.reply-kv__value')
  const label = `答卷${item.group_code ? '题组内' : ''}${item.label}`
  await expect(value, `${label} 应按题目身份唯一展示`).toHaveCount(1)
  const answer = entry.answer
  switch (item.type_code) {
    case 'image_upload':
    case 'signature': {
      const images = value.locator('img')
      await expect(images, `${label} 图片数量`).toHaveCount(answer.length)
      await expect.poll(() => images.evaluateAll(nodes => nodes.every(img => img.complete && img.naturalWidth > 0)),
        { message: `${label} 图片可解码` }).toBe(true)
      break
    }
    case 'matrix':
    case 'matrix_choice':
      await checkMatrix(page, value, item, answer)
      break
    case 'sort':
    case 'gender':
    case 'radio':
    case 'checkbox':
    case 'select': {
      const choices = answer.value.map(id => item.option.choices.find(choice => choice.value === id).name)
      for (const name of choices) await expect(value, `${label} 应展示所选选项`).toContainText(name)
      if (item.type_code === 'sort') {
        const text = await value.innerText()
        const offsets = choices.map(name => text.indexOf(name))
        expect(offsets, `${label} 应按作答顺序排列`).toEqual([...offsets].sort((a, b) => a - b))
      }
      break
    }
    case 'cascader': {
      const names = selectedPath(item.option.choices, answer.value.at(-1))
      flowExpect(names, '级联选择应关联有效的选项路径').toBeTruthy()
      for (const name of names) await expect(value, `${label} 应展示完整层级`).toContainText(name)
      break
    }
    case 'time':
      await expect(value, label).toHaveText([answer.hour, answer.minute, answer.second].map(n => String(n).padStart(2, '0')).join(':'))
      break
    default: {
      const text = { username: answer.name_zh, mobile: answer.mobile, address: answer.street, id_card: answer.value,
        birthday: answer.value, file_upload: answer[0]?.original_name }[item.type_code] ?? answer
      await expect(value, label).toContainText(String(text))
    }
  }
}

export async function inspectReply(context, list) {
  const { page, activity, form, enrollment, assertions } = context
  const index = list.list.findIndex(record => record.id === enrollment.submissionId)
  flowExpect(index, '应在反馈记录中定位当前答卷').toBeGreaterThanOrEqual(0)
  const record = list.list[index]
  expect(record.channel?.code, '答卷列表来源渠道与创建结果一致').toBe(form.settings.channel.code)
  expect(record.channel?.title, '答卷列表渠道名称与创建结果一致').toBe(form.settings.channel.title)
  assertActivityFeedback(record.audit_info)
  expect(record.revision_no, '答卷版本与发布时一致').toBe(activity.revisionNo)
  assertSubmissionScore(record, assertions.totalScore, '活动反馈记录')
  const target = tableRows(page).nth(index)
  await expect(target, '反馈记录应展示主报名者姓名').toContainText(assertions.primaryContactName)
  await checkActivityAuditAction(target, record.audit_info, activity.adminLocale)
  const { data } = await observeAction(context, `${SUBMISSIONS}/${record.id}`, () => clickWhenReady(target.getByRole('button', { name: VIEW })))
  const drawer = page.locator('.submission-reply-detail-drawer .arco-drawer:visible')
  await expect(drawer, '查看答卷应打开详情抽屉').toBeVisible()
  expect(data.submission.id, '查看的答卷 ID 与公开报名一致').toBe(enrollment.submissionId)
  expect(data.submission.form_id, '查看的答卷属于本次活动').toBe(activity.formId)
  assertSubmissionScore(data.submission, assertions.totalScore, '活动反馈详情')
  assertActivityFeedback(data.audit_info)
  expect(data.audit_info?.audit_status, '活动反馈列表与详情核准状态一致').toBe(record.audit_info?.audit_status)
  const history = await inspectPublishedVisibility(page, {
    apiBaseUrl: context.apiBaseUrl, formId: activity.formId, authorization: context.options.extraHTTPHeaders.Authorization,
    list, detail: data,
  })
  expect(history.current, '活动反馈发布历史应匹配本次版本').toBe(activity.revisionNo)
  await inspectDetailSections(page, drawer, data, 'page', form.settings.channel)
  await assertDetailAutoNumber(drawer, data)
  const labels = drawer.locator('.reply-section--system .reply-kv__label')
  await expect(labels.filter({ hasText: /^(特殊编号|特殊編號|Special Number)$/i }),
    '活动反馈详情不应再显示旧的特殊编号文案').toHaveCount(0)
  await assertTotalScoreVisibility(labels, data.show_total_score, '活动反馈详情', { recordOnly: true })
  await checkActivityAuditTab(drawer, context.auditEnabled, activity.adminLocale)
  // 付款题在独立的付款卡片展示，答卷正文只渲染普通作答项。
  const items = form.items.filter(item => item.item_kind !== 'system'
    && !['page', 'description', 'divider', 'field_group', 'payment'].includes(item.type_code))
  for (const published of items) {
    const item = data.items.find(candidate => candidate.item_key === published.item_key)
    flowExpect(item, `答卷中保留发布的 ${published.label}`).toBeTruthy()
    expect(item.type_code, `${published.label} 题型`).toBe(published.type_code)
    flowExpect(item.value?.length, `${published.label} 应有回答`).toBeGreaterThan(0)
    await checkAnswer(page, drawer.locator('.reply-section--response'), item)
  }
  await assertDetailChoiceSupplements(page, data.items, assertions.choiceSupplements ?? {})
  await clickWhenReady(drawer.locator('.arco-drawer-close-btn'))
  await flowExpect(drawer).toBeHidden()
  return record
}

export async function inspectActivityLists(context) {
  const list = await openList(context)
  const record = await inspectReply(context, list)
  await checkSubmissionFilters(context)
  await checkSorting(context, list)
  const registrants = await openRegistrants(context)
  await checkRegistrantList(context, registrants, record)
}

function registrantRow(page, row) {
  return tableRows(page).filter({ has: page.getByText(row.form_submission_id, { exact: true }) })
    .filter({ has: page.getByText(row.name, { exact: true }) })
}

async function checkRegistrantDetails(context, row) {
  const { page, activity, enrollment } = context
  const target = registrantRow(page, row)
  await expect(target, '报名者列表按答卷 ID 和姓名定位唯一记录').toHaveCount(1)
  const contact = target.getByRole('link', { name: row.name, exact: true })
  await expect(contact, '报名者姓名提供联系人入口').toBeVisible()
  const url = new URL(await contact.getAttribute('href'), page.url())
  expect(url.searchParams.get('id'), '联系人链接指向当前报名者').toBe(row.contact.id)
  await expect(target, '报名者列表电话与接口一致').toContainText(row.mobile)
  await expect(target, '报名者列表更新时间与接口一致').toContainText(row.updated_at)
  const { data } = await observeAction(context, `${ENROLLMENTS}/${row.id}`, () => clickWhenReady(target.getByRole('button', { name: VIEW })))
  const modal = page.locator('.registrant-detail-modal:visible')
  await expect(modal, '报名详情弹窗').toBeVisible()
  await expect(modal.locator('.registrant-detail__alert'), '报名详情加载成功').toHaveCount(0)
  expect(data.enrollment.id, '报名详情记录 ID').toBe(row.id)
  expect(data.enrollment.status, '报名状态与列表一致').toBe(row.status)
  expect(data.system_info.submission_id, '报名详情关联当前答卷').toBe(enrollment.submissionId)
  expect(data.submission.submission.form_id, '报名详情关联当前表单').toBe(activity.formId)
  expect(data.contact_info.id, '报名者详情与列表关联相同联系人').toBe(row.contact.id)
  expect(data.contact_info.contact_deleted, '报名者关联联系人正常有效').toBe(false)
  const fields = modal.locator('.registrant-detail__basic-grid dd')
  await expect(fields.nth(0), '报名详情联系人姓名').toHaveText(row.name)
  await expect(fields.nth(1), '报名详情联系人电话').toContainText(data.contact_info.mobile || row.mobile)
  await expect(fields.nth(2), '报名详情联系人邮箱').toHaveText(data.contact_info.email || row.email)
  for (const address of [data.contact_info.full_address, data.contact_info.address].filter(Boolean)) {
    await expect(fields.nth(3), '报名详情联系人地址').toContainText(address)
  }
  await expect(modal.locator('.registrant-detail__related-list dd'), '报名详情关联答卷、报名时间与来源活动')
    .toHaveText([enrollment.submissionId, row.enrollment_time, activity.title])
  await expect(modal.locator('.registrant-detail__signin-count strong').first(), '报名详情签到次数').toHaveText(String(row.signin_count))
  const activeSessions = row.status === 'cancelled' ? [] : [...enrollment.sessionIds].sort()
  expect(data.sessions.map(session => session.id).sort(), '有效报名关联已发布场次，已取消者解除关联').toEqual(activeSessions)
  if (row.status === 'cancelled') {
    await expect(target.getByRole('button', { name: CANCEL }), '已取消报名不提供重复取消入口').toHaveCount(0)
    expect(data.enrollment.cancel_reason, '已取消报名保留原取消原因').toBe(row.cancel_reason)
  }
  expect(data.attendance_rows.map(item => item.activity_session_id).sort(), '出席记录逐一关联本次场次').toEqual([...enrollment.sessionIds].sort())
  await expect(modal.locator('.registrant-attendance'), '出席列表场次数量').toHaveCount(enrollment.sessionIds.length)
  if (enrollment.orderNo) {
    const order = modal.locator('.registrant-detail__payment-link')
    await expect(order, '报名者关联业务订单号').toHaveText(enrollment.orderNo)
    const link = new URL(await order.getAttribute('href'), page.url())
    expect(link.searchParams.get('filter[order_no]'), '订单链接带入本次订单').toBe(enrollment.orderNo)
  }
  await clickWhenReady(modal.locator('.arco-modal-close-btn'))
  await flowExpect(modal).toBeHidden()
}

async function checkRegistrantList(context, registrants, record) {
  const { page, rows, enrollment, read, logger } = context
  const contacts = await read('/contact?per_page=100')
  for (const row of rows) {
    const participant = row.submission_participant_id
    const contact = contacts.list.find(item => item.submission_participant_id === participant)
    const submitted = record.contacts.find(item => item.submission_participant_id === participant)
    expect(contact?.form_submission_id, '联系人列表关联答卷 ID').toBe(enrollment.submissionId)
    expect(contact?.contact_id, '联系人列表与报名者关联同一联系人').toBe(row.contact?.id)
    expect(submitted?.id, '答卷中联系人与报名者关联同一联系人').toBe(row.contact?.id)
    expect(submitted?.name, '答卷中联系人姓名与报名者一致').toBe(row.name)
    const displayed = registrants.list.find(item => item.id === row.id)
    flowExpect(displayed?.form_submission_id, '当前活动报名者列表命中目标记录').toBe(enrollment.submissionId)
    await expect(registrantRow(page, row), '报名者状态与当前语言接口一致').toContainText(displayed.status_text)
    await checkRegistrantDetails(context, row)
  }
  const first = rows[0]
  const target = registrantRow(page, first)
  const linked = await filterList(context, ENROLLMENTS, target.getByText(enrollment.submissionId, { exact: true }), 'form_submission_id', enrollment.submissionId)
  expect(linked.list.map(item => item.id).sort(), '按答卷 ID 检索当前全部报名者').toEqual(rows.map(row => row.id).sort())
  const search = filterButton(page, QUERY)
  const reset = filterButton(page, RESET)
  await filterList(context, ENROLLMENTS, reset)
  const name = page.locator('main .filter-card-field').filter({ has: page.getByText(/^(姓名|Name)$/i) }).locator('input')
  await name.fill(first.name)
  const matched = await filterList(context, ENROLLMENTS, search, 'keyword', first.name)
  expect(matched.list.map(item => item.id), '按姓名检索报名者').toContain(first.id)
  const missing = `missing_${enrollment.submissionId}`
  await name.fill(missing)
  const empty = await filterList(context, ENROLLMENTS, search, 'keyword', missing)
  expect(empty.meta.total, '无匹配姓名不显示报名者').toBe(0)
  await filterList(context, ENROLLMENTS, reset)
  const date = first.enrollment_time.slice(0, 10)
  const dateInputs = page.locator('main .custom-filter .arco-picker input')
  await dateInputs.first().fill(date)
  const panel = page.locator('.arco-panel-date-inner:visible').filter({
    has: page.locator('.arco-picker-header-title').filter({ hasText: date.slice(0, 7) }),
  })
  const day = panel.locator('.arco-picker-cell-in-view').filter({ hasText: new RegExp(`^${Number(date.slice(-2))}$`) })
  await clickWhenReady(day)
  await clickWhenReady(day)
  const dated = await filterList(context, ENROLLMENTS, search, 'created_at_between', `${date},${date}`)
  expect(dated.list.map(row => row.id), '按报名日期检索命中本次报名者').toContain(first.id)
  await filterList(context, ENROLLMENTS, reset)
  await clickWhenReady(page.locator('main .custom-filter .arco-select:visible'))
  const options = page.locator('.arco-select-dropdown:visible .arco-select-option')
  await expect(options, '场次筛选应覆盖发布的每个场次').toHaveCount(enrollment.sessionIds.length)
  await clickWhenReady(options.first())
  const { data, query } = await observeAction(context, ENROLLMENTS, () => clickWhenReady(search))
  expect(enrollment.sessionIds, '筛选应使用本次活动真实场次 ID').toContain(query.get('filter[session_id]'))
  expect(data.list.map(row => row.id), '场次筛选命中本次报名者').toEqual(expect.arrayContaining(rows.map(row => row.id)))
  await filterList(context, ENROLLMENTS, reset)
  logger('success', '已核对活动反馈记录、答卷详情、报名者详情与联系人关联')
}

export async function cancelEnrollmentFromList(context, row) {
  const { page, enrollment } = context
  flowExpect(row.form_submission_id, '取消目标须属于本轮答卷').toBe(enrollment.submissionId)
  await openList(context)
  const list = await openRegistrants(context)
  const current = list.list.find(item => item.id === row.id)
  flowExpect(current?.status, '仅取消本轮仍然有效的报名记录').toBe('success')
  const target = registrantRow(page, row)
  await flowExpect(target, '取消前按姓名和答卷定位唯一报名者').toHaveCount(1)
  await clickWhenReady(target.getByRole('button', { name: CANCEL }))
  const modal = page.locator('.arco-modal:visible').filter({ has: page.locator('.cancel-enrollment-modal') })
  await flowExpect(modal.locator('.cancel-enrollment-modal-participant dd'), '取消确认框核对目标姓名、电话和邮箱')
    .toHaveText([current.name, current.mobile || '-', current.email || '-'])
  const confirm = modal.locator('.arco-modal-footer .arco-btn-primary')
  await clickWhenReady(confirm)
  await flowExpect(modal.locator('.arco-form-item-message'), '空原因必须阻止取消').toBeVisible()
  const reason = `自动化取消报名-${row.id}`
  await modal.locator('textarea').fill(reason)
  const { request } = await observeAction(context, `${ENROLLMENTS}/${row.id}/cancel`, () => clickWhenReady(confirm), 'POST')
  expect(request.postDataJSON().cancel_reason, '取消原因随本次操作提交').toBe(reason)
  await expect(modal, '成功取消后关闭确认框').toBeHidden()
  await expect(target, '取消后保留原报名记录').toBeVisible()
  await expect(target.getByRole('button', { name: CANCEL }), '取消后移除重复取消入口').toHaveCount(0)
  return reason
}
