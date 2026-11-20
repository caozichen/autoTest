import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'
import { openFormSettingsMenu } from './form-navigation.mjs'
import { pasteSettingsRichText } from './form-post-collection-settings.mjs'

const DAY_MS = 86_400_000
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
const shanghaiDay = value => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(value))

function timestamp(value) {
  const result = DATE_TIME.test(value) ? Date.parse(`${value.replace(' ', 'T')}+08:00`) : NaN
  if (!Number.isFinite(result) || new Date(result + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ') !== value) {
    throw new Error('填报时间必须是有效的北京时间 YYYY-MM-DD HH:mm:ss')
  }
  return result
}

export function resolveSubmissionPeriod(variables = {}, now = Date.now()) {
  const startTime = String(variables.SUBMISSION_START_TIME ?? '').trim() || `${shanghaiDay(now - DAY_MS)} 00:00:00`
  const endTime = String(variables.SUBMISSION_END_TIME ?? '').trim() || `${shanghaiDay(now + 7 * DAY_MS)} 23:59:59`
  const start = timestamp(startTime)
  const end = timestamp(endTime)
  if (start >= end || start > now || end <= now) {
    throw new Error('五邮箱填写需要开始时间早于结束时间，且当前时间位于填报时间段内')
  }
  return { startTime, endTime, timeRange: 'in_progress' }
}

export function createPeriodRegression(formId, now = Date.now()) {
  const tips = {
    not_open_message: { title: '填报尚未开始', text: `开始后再来填写 · ${formId}` },
    already_closed_message: { title: '填报已经结束', text: `感谢关注本次填报 · ${formId}` },
  }
  const window = (start, end) => ({
    startTime: `${shanghaiDay(now + start * DAY_MS)} 00:00:00`,
    endTime: `${shanghaiDay(now + end * DAY_MS)} 23:59:59`,
  })
  return { tips, closed: window(-3, -2), upcoming: window(2, 3) }
}

function tipHtml(tip) {
  return `<p><strong>${tip.title}</strong></p><p>${tip.text}</p>`
}

function assertTimeRule(rule, period, label) {
  const expected = { enabled: 1, start_time: period.startTime, end_time: period.endTime }
  const actual = { enabled: Number(rule?.enabled), start_time: rule?.start_time, end_time: rule?.end_time }
  for (const [key, tip] of Object.entries(period.tips ?? {})) {
    actual[key] = rule?.[key]
    expected[key] = tipHtml(tip)
  }
  expect(actual, `${label}填报时间及提示正文应完整保存`).toEqual(expected)
  flowExpect(actual, `${label}填报时间及提示格式必须正确`).toEqual(expected)
}

export async function assertPeriodRejection(page, body, { key, tips, submitting = false }) {
  const code = { not_open_message: 90003, already_closed_message: 90004 }[key]
  const tip = tips[key]
  flowExpect(Number(body?.code), '时间限制应返回对应业务码').toBe(code)
  flowExpect(body?.message, '时间限制应返回本次发布的富文本').toBe(tipHtml(tip))
  const root = submitting ? page.getByRole('dialog') : page
  const rendered = root.locator('.fb-richtext-view').filter({ hasText: tip.text })
  await expect(rendered.locator('strong'), '时间提示的加粗标题应显示').toHaveText(tip.title)
  await flowExpect(rendered.locator('p').last(), '时间提示应实际渲染第二段正文').toHaveText(tip.text)
  await flowExpect(rendered, '时间提示应可见').toBeVisible()
  await flowExpect(page.locator('[data-submit-status="success"]'), '受时间限制时不得显示成功态').toHaveCount(0)
}

export function assertSubmissionPeriod(form, period, label) {
  const rule = form?.submit_config?.time_range_close_rule
  assertTimeRule(rule, period, label)
  flowExpect(form.start_time, `${label}列表筛选使用的开始时间必须同步`).toBe(period.startTime)
  flowExpect(form.end_time, `${label}列表筛选使用的结束时间必须同步`).toBe(period.endTime)
}

async function chooseDateTime(page, trigger, value) {
  await clickWhenReady(trigger)
  const overlay = page.locator('[data-fb-date-overlay]:visible')
  await flowExpect(overlay, '填报时间日历必须唯一显示').toHaveCount(1)
  const [year, month, day, hour, minute, second] = value.match(/\d+/g)
  const monthText = await overlay.locator('.fb-text-sm.fb-font-medium.fb-text-slate-900').innerText()
  const displayed = monthText.match(/(\d{4})\D+(\d{1,2})/)
  flowExpect(Boolean(displayed), '日历必须回显当前年月').toBe(true)
  const offset = (Number(year) - Number(displayed[1])) * 12 + Number(month) - Number(displayed[2])
  flowExpect(Math.abs(offset), '填报时间应在日历可操作的十年范围内').toBeLessThanOrEqual(120)
  for (let i = 0; i < Math.abs(offset); i += 1) {
    await clickWhenReady(overlay.locator(`button:has(svg.lucide-chevron-${offset < 0 ? 'left' : 'right'})`))
  }
  await clickWhenReady(overlay.locator('.fb-grid-cols-7 button:not(.fb-text-slate-300)')
    .filter({ hasText: new RegExp(`^\\s*${Number(day)}\\s*$`) }))
  for (const [column, selected] of [['hour', hour], ['minute', minute], ['second', second]]) {
    await clickWhenReady(overlay.locator(`[data-column="${column}"]`).getByRole('button', { name: selected, exact: true }))
  }
  await clickWhenReady(overlay.getByRole('button', { name: /^(确定|確定|确认|確認|OK)$/i }))
  await flowExpect(overlay, '确认填报日期时间后日历应关闭').toHaveCount(0)
  await flowExpect(trigger, '填报日期时间应完整回显到秒').toHaveText(value)
}

export async function configureSubmissionPeriod({ page, formId, period, readForm, inspectBusinessResponse, logger = () => undefined }) {
  const toggle = page.getByRole('switch', { name: /^(填报开始结束时间开关|填報開始結束時間開關)$/ })
  await openFormSettingsMenu(page, 'form', { ready: toggle, formId, logger, label: '打开填报时间设定' })
  await flowExpect(toggle, '填报时间开关必须可见').toBeVisible()
  const section = toggle.locator('xpath=ancestor::div[contains(@class,"fb-rounded-lg")][1]')
  if (await toggle.getAttribute('aria-checked') !== 'true') await clickWhenReady(toggle)
  else {
    const edit = section.getByRole('button', { name: /编辑填报开始\/结束时间|編輯填報開始\/結束時間/ })
    if (await edit.isVisible()) await clickWhenReady(edit)
  }
  const dates = section.locator('.fb-grid-cols-2 > div')
  await flowExpect(dates, '开始与结束时间应各有一个日期控件').toHaveCount(2)
  await chooseDateTime(page, dates.nth(0).locator('button').first(), period.startTime)
  await chooseDateTime(page, dates.nth(1).locator('button').first(), period.endTime)
  if (period.tips) {
    const editors = section.locator('.ProseMirror[contenteditable="true"]')
    await flowExpect(editors, '未开始和已结束提示均应使用富文本编辑器').toHaveCount(2)
    for (const [index, key] of ['not_open_message', 'already_closed_message'].entries()) {
      const tip = period.tips[key]
      await pasteSettingsRichText(editors.nth(index), tipHtml(tip), tip.title)
    }
  }
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.endsWith(`/be/form/${formId}/config`), { timeout: scaleTimeout(30_000) }),
    clickWhenReady(section.getByRole('button', { name: /^(确认|確認|确定|確定)$/ })),
  ])
  const outcome = await inspectBusinessResponse(response, '保存填报开始和结束时间')
  flowExpect(outcome.succeeded, '填报时间保存必须成功').toBe(true)
  const submitted = response.request().postDataJSON()?.submit_config?.time_range_close_rule
  assertTimeRule(submitted, period, '设置保存请求')
  assertSubmissionPeriod(await readForm(), period, '草稿回读')
  logger('success', '填报开始和结束时间已通过页面设置并独立回读', period)
  return period
}
