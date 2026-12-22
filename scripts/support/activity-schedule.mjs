import { setTimeout as delay } from 'node:timers/promises'
import { expect as flowExpect } from './environment-timeouts.mjs'
import { expect } from './recorded-expect.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

// 报名时间按香港当地时间保存。公开页在读取配置时就会拒绝未开放的活动。
export async function waitForSignupStart(signupStart, { signal, logger } = {}) {
  const start = Date.parse(signupStart?.replace(' ', 'T') + '+08:00')
  if (!Number.isFinite(start)) throw new Error('活动报名开始时间无效')
  const remaining = start - Date.now()
  if (remaining <= 0) return
  if (remaining > 125_000) throw new Error(`活动尚未开放，请在香港时间 ${signupStart} 后报名`)
  logger?.('info', '等待活动开放报名', { signupStart, remaining })
  await delay(remaining + 1000, undefined, { signal })
}

// 使用香港当地的年月日做纯日期计算，避免执行机器时区影响星期及跨月结果。
export function buildSchedule(sample) {
  const start = Date.parse(`${sample.date}T00:00:00Z`)
  const days = Array.from({ length: sample.recurring ? 71 : 1 }, (_, offset) => new Date(start + offset * 86_400_000))
  const ymd = day => day.toISOString().slice(0, 10)
  const slots = [{
    start: '09:00', end: '11:00', remark: sample.remark,
    dates: sample.recurring ? [sample.date, ymd(days[2]), ymd(days[7])] : [sample.date],
    addresses: [sample.address],
  }]
  if (sample.recurring) {
    // 每周选活动起始日所在星期，每月固定选 1 日，分别排除第二次和第一次命中。
    const weekday = days[0].getUTCDay() || 7
    const weekly = days.filter(day => (day.getUTCDay() || 7) === weekday).map(ymd)
    const monthly = days.filter(day => day.getUTCDate() === 1).map(ymd)
    slots.push({
      start: '13:00', end: '15:00', remark: `${sample.remark} B`, addresses: [`${sample.address} B`],
      repeat: { repeat_every: 1, repeat_unit: 'week', weekdays: [weekday], excluded_dates: [weekly[1]] },
      dates: weekly.filter(date => date !== weekly[1]),
    }, {
      start: '16:00', end: '18:00', remark: `${sample.remark} C`, addresses: [`${sample.address} C1`, `${sample.address} C2`],
      repeat: { repeat_every: 1, repeat_unit: 'month', month_days: [1], excluded_dates: [monthly[0]] },
      dates: monthly.slice(1),
    })
  }
  return { slots, endDate: ymd(days.at(-1)), sessionCount: slots.reduce((sum, slot) => sum + slot.dates.length, 0) }
}

async function selectDay(calendar, date) {
  const [year, month, day] = date.split('-').map(Number)
  const title = calendar.locator('.activity-calendar-picker__title')
  const [currentYear, currentMonth] = (await title.innerText()).match(/\d+/g).map(Number)
  const offset = (year - currentYear) * 12 + month - currentMonth
  const nav = calendar.locator('.activity-calendar-picker__nav').nth(offset < 0 ? 0 : 1)
  for (let i = 0; i < Math.abs(offset); i++) await clickWhenReady(nav)
  await flowExpect(title, '时段日历应显示目标月份').toHaveText(new RegExp(`${year}\\D+0?${month}\\D*$`))
  const cell = calendar.getByRole('grid').getByRole('button', { name: String(day), exact: true })
  await clickWhenReady(cell)
  await expect(cell, `时段日历应选中 ${date}`).toHaveClass(/\bis-selected\b/)
}

async function configureDates(page, card, slot) {
  const panel = card.locator('.activity-config__session-schedule-panel')
  if (slot.repeat) {
    await clickWhenReady(panel.getByRole('radio').nth(1))
    const picker = panel.locator('.activity-cycle-repeat-picker')
    await picker.locator('input').first().fill('1')
    if (slot.repeat.repeat_unit === 'month') {
      await clickWhenReady(picker.locator('[role=combobox]').first())
      await clickWhenReady(page.getByRole('listbox').getByRole('option').filter({ hasText: /月|month/i }))
      const days = picker.locator('.activity-cycle-repeat-picker__monthday-btn')
      if (!await days.first().evaluate(button => button.classList.contains('is-active'))) await clickWhenReady(days.first())
      await expect(picker.locator('.activity-cycle-repeat-picker__monthday-btn.is-active'), '每月仅选一日').toHaveCount(1)
    } else {
      const weekday = picker.locator('.activity-cycle-repeat-picker__weekday-btn').nth(slot.repeat.weekdays[0] - 1)
      await clickWhenReady(weekday)
      await expect(weekday, '按周重复应选中指定星期').toHaveClass(/\bis-active\b/)
    }
    await selectDay(picker.locator('.activity-calendar-picker'), slot.repeat.excluded_dates[0])
  } else {
    for (const date of slot.dates) await selectDay(panel.locator('.activity-calendar-picker'), date)
  }
  await clickWhenReady(panel.locator('.activity-calendar-picker__footer button'))
  await flowExpect(panel.locator('.activity-calendar-picker__preview-body'), '日期规则应进入已确认状态').toBeVisible()
}

async function selectTime(field, value) {
  const [hour, minute] = value.split(':')
  const trigger = field.locator('button').first()
  await clickWhenReady(trigger)
  for (const [column, part] of [['hour', hour], ['minute', minute]]) {
    await clickWhenReady(field.locator(`[data-column="${column}"]`).getByRole('button', { name: part, exact: true }))
  }
  await clickWhenReady(field.getByRole('button', { name: /^(确定|確定|确认|確認|Confirm|OK)$/i }))
  await flowExpect(trigger, '时段选择后应回显时分').toHaveText(value)
}

async function expectInvalidSchedule(page, next, pattern, label) {
  await clickWhenReady(next)
  const error = page.locator('.activity-config__error-text').filter({ hasText: pattern }).first()
  await flowExpect(error, label).toBeVisible({ timeout: 5000 })
  await expect(error, label).toHaveText(pattern)
}

export async function configureSlots(page, sample, next) {
  const cards = page.locator('.activity-config__session-card')
  await flowExpect(cards, '活动初始应有一个时段编辑器').toHaveCount(1)
  for (const [index, slot] of sample.slots.entries()) {
    if (index) await clickWhenReady(page.getByRole('button', { name: /继续添加时段|繼續新增時段|Add another session/i }))
    const card = cards.nth(index)
    await card.getByPlaceholder(/^(例如：工作坊|Example: Workshop)$/i).fill(slot.remark)
    const times = card.locator('.activity-config__compact-field')
    await flowExpect(times, '时段应提供开始和结束两个时间控件').toHaveCount(2)
    await selectTime(times.nth(0), slot.start)
    await selectTime(times.nth(1), slot.end)
    if (!sample.recurring) continue
    if (index === 0) {
      await expectInvalidSchedule(page, next, /至少勾[选選]|Select at least 1 activity date|[确確][认認]|Confirm/i, '空日历应拦截保存')
      const edit = card.locator('.activity-calendar-picker__preview-body button').first()
      if (await edit.isVisible()) await clickWhenReady(edit)
    }
    await configureDates(page, card, slot)
    if (!index) continue
    for (const [place, address] of slot.addresses.entries()) {
      await clickWhenReady(card.getByRole('button', { name: /自定义地址|自訂地址|Custom address/i }))
      const location = card.locator('.activity-config__session-address-item').nth(place)
      const field = location.getByPlaceholder(/^(输入详细地址|輸入詳細地址|Enter detailed address)$/)
      await field.fill(address)
      await expect(field, '时段自定义地址应回显').toHaveValue(address)
    }
    if (index === 1) {
      await selectTime(times.first(), '10:00')
      await expectInvalidSchedule(page, next, /不可重[叠疊]|cannot overlap/i, '同日时段时间重叠应拦截保存')
      await selectTime(times.first(), slot.start)
    }
  }
}
