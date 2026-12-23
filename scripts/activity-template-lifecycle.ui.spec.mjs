import { check, runActivityAdmin } from './support/activity-admin.mjs'
import { navigateAdmin, resolveOperations, uiWrite, validId, verifySource } from './support/activity-operations.mjs'
import { verifyClone } from './support/activity-inheritance.mjs'
import { verifySchedule } from './support/activity-sessions.mjs'
import { expect as flowExpect } from './support/environment-timeouts.mjs'
import { getFormListRecords } from './support/form-list-response.mjs'
import { clickWhenReady } from './support/ui-readiness.mjs'
import { dismissFormOnboarding, waitForDesignerBootstrap } from './form-all-fields-publish.ui.spec.mjs'
import { identifyCreatedTemplate } from './form-save-template-management.ui.spec.mjs'
import { identifyNewCopy, openFormMoreMenu } from './form-copy-delete-archive.ui.spec.mjs'
import { requireEditConflict } from './form-edit-concurrency.ui.spec.mjs'
import { publishActivity } from './activity-single-publish.ui.spec.mjs'

const templates = async ctx => (await ctx.request('/form/template')).list
const movable = records => records.filter(r => ![true, 1, '1'].includes(r.is_system))
const ids = list => new Set(list.map(r => r.id))
const list = async (ctx, title) => {
  const filter = new URLSearchParams({ 'filter[title]': title, 'filter[form_type]': 'activity', per_page: '100' })
  const data = await ctx.request('/form/list?' + filter)
  return getFormListRecords({ data }, '活动列表')
}

async function saveTemplate(ctx) {
  const { page, activity } = ctx
  const { formId, title } = activity
  const previous = ids(await templates(ctx))
  await navigateAdmin(ctx, '/form-activity/list')
  const search = page.getByPlaceholder(/请输入标题|請輸入標題|Please enter title|Enter a title or note/i)
  await flowExpect(search).toBeVisible()
  await dismissFormOnboarding(page)
  const tabs = page.locator('.form-activity-audit-tabs')
  if (await tabs.isVisible()) await clickWhenReady(tabs.getByText(/^(已发布|已發[佈布]|Published)$/i))
  await search.fill(title)
  const [response] = await Promise.all([page.waitForResponse(r => {
    const url = new URL(r.url())
    return url.pathname.endsWith('/be/form/list') && url.searchParams.get('filter[title]') === title
  }), clickWhenReady(page.getByRole('button', { name: /^(查询|查詢|搜索|搜尋|Search)$/i }))])
  const records = getFormListRecords(await response.json(), '存为模板前的活动列表')
  check(records.find(r => r.id === formId)?.activity_code, activity.activityCode, '活动列表源编号')
  const row = page.locator('.arco-table-tr').filter({ has: page.locator('.form-activity-list-operation-bar a[href*="id=' + formId + '"]') })
  await flowExpect(row).toHaveCount(1)
  const menu = await openFormMoreMenu(page, row, '活动')
  await clickWhenReady(menu.getByText(/存为模板|存為範本|儲存為範本|Save as template/i).last())
  const modal = page.locator('.form-save-as-template-modal:visible')
  const input = modal.locator('#form-save-as-template-name')
  await flowExpect(input).toHaveValue(title)
  await flowExpect(modal.locator('#form-save-as-template-remark')).toHaveValue('')
  const name = derivedTitle(activity, '模板')
  await input.fill(name)
  const { data, payload } = await uiWrite(page, 'POST', '/form/' + formId + '/template',
    () => clickWhenReady(modal.getByRole('button', { name: /^(确认保存|確認儲存|确认储存|Save)$/i })))
  check(payload, { name, remark: '' }, '模板保存请求')
  await flowExpect(modal).toBeHidden()
  const record = identifyCreatedTemplate(await templates(ctx), previous, name, formId, validId(data.id, '新模板'))
  check(validId(record.form_id, '模板草稿'), data.form_id, '模板编辑草稿关联')
  check(record.type, 'activity', '保存为活动模板')
  return record
}

function derivedTitle(activity, purpose) {
  const label = activity.adminLocale === 'en-US' ? (purpose === '模板' ? 'Template' : 'Copy') : purpose
  return activity.title.replace(/-\d{13}$/, '') + '-' + label + '-' + Date.now()
}

async function editTemplate(ctx, record) {
  const { request, page, observer, logger } = ctx
  const { id, form_id: designer, name } = record
  const base = '/form/template/' + id
  const remark = '自动化活动模板-' + id
  observer.setPhase('模板排序、备注与草稿独立编辑')
  await request(base + '/remark', { remark }, 0, 'PUT')
  for (const [action, index] of [['top', 0], ['bottom', -1]]) {
    await request(base + '/' + action, {}, 0, 'PUT')
    const sorted = movable(await templates(ctx))
    check(sorted.at(index)?.id, id, '机构模板排序 ' + action)
    check(sorted.at(index).remark, remark, '模板备注回读')
  }
  await verifyClone(ctx, designer, name, '模板')
  await navigateAdmin(ctx, '/form-activity/designer?id=' + designer + '&type=activity')
  await waitForDesignerBootstrap(page, logger)
  const editor = page.locator('h1 .editable-div[contenteditable="true"]').first()
  await flowExpect(editor).toHaveText(name)
  const title = record.expectedTitle
  await editor.fill(title)
  await editor.blur()
  await flowExpect(editor).toHaveText(title)
  const prefix = '/form/' + designer
  const [, saved] = await Promise.all([
    uiWrite(page, 'PUT', prefix + '/config'),
    uiWrite(page, 'PUT', prefix + '/items', () => clickWhenReady(page.getByRole('button', { name: /^(保存|儲存|Save)$/i }))),
  ])
  check(saved.payload.title, title, '模板设计器只修改标题')
  check((await request(prefix + '?draft=1')).form.title, title, '模板草稿标题')
  check((await templates(ctx)).find(r => r.id === id)?.name, title, '模板改名同步列表')
  return { title, remark }
}

async function applyTemplate(ctx, record, { title, remark }) {
  const { page, activity, logger, observer } = ctx
  observer.setPhase('搜索、套用并发布活动模板')
  await navigateAdmin(ctx, '/form-activity/index?type=activity')
  await dismissFormOnboarding(page)
  const section = page.locator('.form-template-create-section')
  const [response] = await Promise.all([page.waitForResponse(r => {
    const url = new URL(r.url())
    return url.pathname.endsWith('/be/form/template') && url.searchParams.get('keyword') === title
  }), section.locator('input[name="form-template-search"]').fill(title)])
  const body = await response.json()
  check(Number(body.code), 0, '模板名称搜索成功')
  check(body.data.list.filter(r => r.name === title && r.type === 'activity').map(r => r.id), [record.id], '模板搜索精确匹配')
  const card = section.locator('.form-template-card').filter({ has: page.getByText(title, { exact: true }) })
  await flowExpect(card).toHaveCount(1)
  await flowExpect(card.locator('.form-template-card__remark')).toHaveText(remark)
  const previous = ids(await list(ctx, title))
  const { data } = await uiWrite(page, 'POST', '/form/template/' + record.id + '/create-form', () => clickWhenReady(card))
  const child = validId(data.id, '套用模板新表单')
  check([activity.formId, record.form_id, ...previous].includes(child), false, '套用模板创建独立草稿')
  check(data.form_id, child, '套用模板返回表单 ID 一致')
  await page.waitForURL(url => url.pathname === '/form-activity/designer' && url.searchParams.get('id') === child
    && url.searchParams.get('type') === 'activity')
  await waitForDesignerBootstrap(page, logger)
  await flowExpect(page.locator('h1 .editable-div[contenteditable="true"]').first()).toHaveText(title)
  const { form, target } = await verifyClone(ctx, child, title, '套用')
  const revision = Number(form.draft_revision_no)
  await publishActivity(page, child, revision, logger, activity.adminLocale)
  ctx.applied = { child, title, childActivityId: target.id, revision }
  const live = await verifyClone(ctx, child, title, '发布')
  check(Number(live.form.current_revision_no), revision, '套用首次发布版本')
  check(live.target.id, target.id, '发布前后活动身份不变')
  check(live.target.activity_code, target.activity_code, '套用发布不换号')
  return ctx.applied
}

async function removeTemplate(ctx, record) {
  const found = movable(await templates(ctx)).find(r => r.id === record.id)
  check(found?.form_id, record.form_id, '仅删除本次机构模板')
  check([record.name, record.expectedTitle].includes(found.name) && found.type === 'activity', true, '模板身份或名称异常时停止清理')
  check(found.form_id !== ctx.activity.formId, true, '禁止删除源表单')
  const result = await ctx.request('/form/template/' + record.id, undefined, 0, 'DELETE')
  check(result.success, true, '删除模板成功')
  check(ids(await templates(ctx)).has(record.id), false, '模板列表已移除本次模板')
}

export async function republish(ctx, { child, title, revision }) {
  const { request, send, observer } = ctx
  observer.setPhase('并发编辑、发布与历史版本')
  const base = '/form/' + child
  const draft = async () => (await request(base + '?draft=1')).form
  const [first, second, history] = await Promise.all([draft(), draft(), request(base + '/revisions/' + revision)])
  check(first.title, title, '删除模板不影响新活动')
  check(first.status, 'published', '操作目标仍为已发布副本')
  check(Number(first.draft_revision_no), 0, '仅在无外部草稿时编辑副本')
  check(Number(first.submission_count), 0, '无外部报名才允许变更副本')
  check(Number(first.current_revision_no), revision, '编辑前版本')
  check(Boolean(first.edit_token && first.edit_token === second.edit_token), true, '两次读取相同编辑令牌')
  const header = first.theme_config.header_image
  const key = Object.hasOwn(header, 'show') ? 'show' : 'hidden'
  const original = Number(header[key])
  check([0,1,2].includes(original), true, '头图开关已配置')
  const changed = key === 'hidden' ? (original === 1 ? 2 : 1) : (original === 1 ? 0 : 1)
  const payload = value => ({ revision_no: revision, expected_edit_token: first.edit_token,
    theme_config: { header_image: { [key]: value } } })
  await request(base + '/config', payload(changed), 0, 'PUT')
  const saved = await draft()
  check(Number(saved.theme_config.header_image[key]), changed, '副本草稿已保存')
  check(Boolean(saved.edit_token && saved.edit_token !== first.edit_token), true, '编辑后令牌更新')
  for (const [method, path, body] of [['PUT','/config',payload(original)], ['POST','/publish',{ expected_edit_token: second.edit_token }]]) {
    const response = await send(method, base + path, body)
    requireEditConflict(response.status(), await response.json(), '旧版本 ' + path)
  }
  const current = await draft()
  check(current.edit_token, saved.edit_token, '冲突不覆盖新草稿')
  check(Number((await request(base)).form.theme_config.header_image[key]), original, '冲突不改变正式版本')
  const published = await request(base + '/publish', { expected_edit_token: current.edit_token })
  check(published.form_id, child, '重新发布目标')
  check(Number(published.revision_no), revision + 1, '发布后版本递增')
  const [versions, old, live] = await Promise.all([
    request(base + '/revisions'), request(base + '/revisions/' + revision), request(base),
  ])
  check(versions.current_revision_no, revision + 1, '版本列表当前版本')
  check(versions.revisions.map(r => r.revision_no), [revision + 1, revision], '副本仅含两次发布历史')
  check(Boolean(history.snapshot?.activity && history.snapshot?.items?.length), true, '历史快照必须含排期与题目')
  check(old.snapshot, history.snapshot, '原发布版本题目、译文、邮件和活动快照未变')
  check(Number(live.form.theme_config.header_image[key]), changed, '发布后显示新配置')
  return revision + 1
}

export async function restoreAndClose(ctx, child, revision) {
  const { request, observer } = ctx
  observer.setPhase('历史版本恢复、撤销及报名开关')
  const base = '/form/' + child
  const draft = async () => (await request(base + '?draft=1')).form
  const current = await draft()
  check(Number(current.current_revision_no), revision, '恢复前核对发布版本')
  check(Number(current.draft_revision_no), 0, '恢复前副本应无其他草稿')
  check(Number(current.submission_count), 0, '恢复前副本应无报名')
  const restore = (revision_no, token) => request(base + '/restore-revision', { revision_no, expected_edit_token: token })
  const restored = await restore(revision - 1, current.edit_token)
  check(restored.status, 'draft', '历史恢复只生成草稿')
  check(restored.restored_from_revision_no, revision - 1, '正确记录草稿恢复来源')
  const [saved, comparison, original] = await Promise.all([
    draft(), request(base + '/revisions/draft-comparison'), request(base + '/revisions/' + (revision - 1)),
  ])
  check(saved.edit_token, restored.edit_token, '恢复后编辑令牌一致')
  check(comparison.published.revision_no, revision, '历史恢复不影响当前发布版')
  check(comparison.draft.revision_no, revision + 1, '恢复写入全新草稿版本')
  check(comparison.draft.snapshot.form_schema.theme_config.header_image, original.snapshot.form_schema.theme_config.header_image,
    '恢复草稿还原历史头图设置')
  check(comparison.draft.snapshot.items.map(item => item.item_key), original.snapshot.items.map(item => item.item_key),
    '恢复草稿还原题目与顺序')
  check(Boolean(original.snapshot.activity?.slots?.length), true, '历史版本包含活动时段')
  check(comparison.draft.snapshot.activity, original.snapshot.activity, '恢复草稿还原活动配置、排期及场地')
  const discarded = await restore(revision, saved.edit_token)
  check(discarded.status, 'published', '恢复当前版丢弃未发布草稿')
  const latest = await draft()
  check(Number(latest.draft_revision_no), 0, '恢复操作后不残留草稿')
  check(Number(latest.current_revision_no), revision, '撤销恢复保留正式版本')
  check(latest.theme_config?.header_image, current.theme_config?.header_image, '撤销恢复保留最新正式版头图')
  for (const is_closed of [1, 2]) {
    const result = await request(base + '/closure', { is_closed }, 0, 'PUT')
    check(Number(result.is_closed), is_closed, '切换报名开关')
    const { form } = await request(base)
    check(Number(form.is_closed), is_closed, is_closed === 1 ? '报名已关闭' : '报名已重新开放')
    check(Number(form.current_revision_no), revision, '关闭和重新开放不产生新版本')
  }
}

async function duplicate(ctx, child) {
  const { activity, request, observer } = ctx
  observer.setPhase('普通复制、草稿隔离与删除')
  const before = ids(await list(ctx, activity.title))
  const result = await request('/form/' + activity.formId + '/duplicate', {})
  const copy = validId(result.id, '复制活动')
  check([child, activity.formId, ...before].includes(copy), false, '复制必须返回新表单')
  const base = '/form/' + copy
  const { form } = await request(base + '?draft=1')
  check(form.id, copy, '复制草稿 ID')
  check(form.status, 'draft', '复制为草稿')
  check(form.title.startsWith(activity.title + ' - '), true, '复制名称包含源标题和本地化后缀')
  identifyNewCopy(await list(ctx, form.title), before, form.title, activity.formId, copy)
  try {
    await verifyClone(ctx, copy, form.title, '复制')
    await request(base + '/archive', {}, 40004)
  } finally {
    const latest = (await request(base + '?draft=1')).form
    check(latest.id === copy && latest.status === 'draft' && latest.title === form.title
      && Boolean(form.edit_token) && latest.edit_token === form.edit_token && Number(latest.submission_count) === 0, true, '只清理本次未被编辑的复制草稿')
    await request(base, undefined, 0, 'DELETE')
  }
  check(ids(await list(ctx, form.title)).has(copy), false, '复制草稿删除后列表无残留')
  return copy
}

export async function archiveApplied(ctx) {
  const { request, activity, applied } = ctx
  const { child, title, childActivityId, revision } = applied
  const base = '/form/' + validId(child, '归档副本')
  check(child !== activity.formId && childActivityId !== activity.activityId, true, '源活动不能归档')
  const [{ form }, detail] = await Promise.all([request(base + '?draft=1'), request(base + '/activity')])
  check(detail.activity.id === childActivityId && detail.activity.form_id === child, true, '归档前复核副本活动身份')
  check(form.id === child && form.title === title && form.status === 'published' && Number(form.submission_count) === 0
    && Number(form.current_revision_no) === revision && Number(form.draft_revision_no) === 0, true,
    '仅归档本轮无报名且无额外修改的已发布副本')
  ctx.archiveAttempted = true
  const archived = await request(base + '/archive', {})
  check(archived.status, 'archived', '归档成功')
  check((await request(base)).form.status, 'archived', '归档状态持久化')
}

async function lifecycle(ctx) {
  const { activity, request, read, previous, observer } = ctx
  const { formId, activityId, activityCode } = activity
  Object.assign(ctx, await verifySource(ctx))
  const schedule = await read('/activity/session')
  const original = verifySchedule(schedule)
  if (previous) {
    check(schedule.summary.attended_times, previous.attended, '承接签到结果')
    if (!previous.skipped) {
      check(original.find(r => r.id === previous.sessionId)?.attended_count, 1, '承接已签到场次')
      const record = await read('/activity/enrollment/' + validId(previous.enrollmentId, '已签到报名'))
      const row = record.attendance_rows.find(r => r.activity_session_id === previous.sessionId)
      check(row?.attendance_state, previous.state, '套用前核对报名者出席状态')
      check(row.recognized_minutes, previous.minutes, '套用前核对认定时长')
    }
  }
  observer.setPhase('从已发布活动保存机构模板')
  const template = await saveTemplate(ctx)
  template.expectedTitle = derivedTitle(activity, '套用')
  let applied
  try {
    const edited = await editTemplate(ctx, template)
    applied = await applyTemplate(ctx, template, edited)
  } finally {
    await removeTemplate(ctx, template)
  }
  const { child, title, childActivityId } = applied
  const revisionNo = await republish(ctx, applied)
  applied.revision = revisionNo
  await restoreAndClose(ctx, child, revisionNo)
  await verifyClone(ctx, child, title, '发布')
  const copy = await duplicate(ctx, child)
  observer.setPhase('归档副本并复核源活动')
  const base = '/form/' + child
  await archiveApplied(ctx)
  await request(base + '/closure', { is_closed: 2 }, 40004, 'PUT')
  check((await request(base)).form.status, 'archived', '归档后不可重新开放报名')
  const after = await verifySource(ctx)
  check(after.source.form.submission_count, ctx.source.form.submission_count, '源活动名额未变')
  const roster = list => list.map(r => [r.id, r.form_submission_id, r.status, r.signin_count]).sort()
  check(roster(after.roster), roster(ctx.roster), '源活动报名与答卷不变')
  const final = await read('/activity/session')
  check(final.summary, schedule.summary, '源活动场次与出席统计不变')
  const sessions = list => list.map(r => [r.id, r.session_date, r.session_start_time, r.session_end_time,
    r.status, r.expected_count, r.attended_count, r.location]).sort()
  check(sessions(verifySchedule(final)), sessions(original), '源活动各场次、地点与出席明细不变')
  return { lifecycleContract: { formId, activityId, activityCode, templateId: template.id, templateDeleted: true,
    deletedCopyId: copy, archivedFormId: child, archivedActivityId: childActivityId, title, revisionNo } }
}

export function run(options) {
  return runActivityAdmin(options, resolveOperations(options), '活动模板与生命周期管理', async ctx => {
    try {
      return await lifecycle(ctx)
    } catch (error) {
      if (ctx.applied && !ctx.archiveAttempted && !ctx.signal?.aborted) {
        try {
          await archiveApplied(ctx)
        } catch (cleanupError) {
          ctx.logger('warn', '副本未能安全归档，保留现场', { formId: ctx.applied.child, message: cleanupError.message })
        }
      }
      throw error
    }
  })
}
