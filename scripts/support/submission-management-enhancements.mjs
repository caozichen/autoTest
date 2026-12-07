import { publicOriginForSite } from '../../shared/form-environment.mjs'
import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

export const SUBMISSION_TIME_VALUE_SELECTOR = '.reply-submitted-at > span:not(.comp-status, .reply-unread-dot)'

export function parseChoiceSupplements(value) {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('choiceSupplements 必须是题目与选项对应的补充文字对象')
  return Object.fromEntries(Object.entries(value).map(([key, options]) => {
    if (!key || !options || typeof options !== 'object' || Array.isArray(options)) throw new Error('choiceSupplements 题目格式不正确')
    for (const [option, text] of Object.entries(options)) {
      if (!option || typeof text !== 'string' || !text || [...text].length > 1000) throw new Error('choiceSupplements 补充文字必须为 1–1000 字符')
    }
    return [key, { ...options }]
  }))
}

export function choiceSearchLabel(displayValue, supplements = {}) {
  let label = String(displayValue)
  // Table cells include answer supplements; filter options contain only the
  // configured label. Remove only known answer text, preserving label brackets.
  for (const text of Object.values(supplements)) label = label.replaceAll(`（${text}）`, '')
  return label.split(/[,，、]/)[0].trim()
}

// A separate, unauthenticated context prevents the admin token from reaching
// the public form domain. These requests only read the stock after UI actions.
export async function readPublicChoiceStock(browser, { siteBaseUrl, formId, ignoreHTTPSErrors = false, recordApiResponse }) {
  const context = await browser.newContext({ ignoreHTTPSErrors })
  const url = `${publicOriginForSite(siteBaseUrl)}/api/f/form/${encodeURIComponent(formId)}?skip_visit=1`
  const start = performance.now()
  try {
    const response = await context.request.get(url, { timeout: scaleTimeout(30_000) })
    const body = await response.json()
    recordApiResponse?.({ timestamp: new Date().toISOString(), name: 'UI 操作后公开选项余量回读', method: 'GET', url,
      status: response.status(), ok: response.ok() && Number(body?.code) === 0,
      durationMs: Math.round(performance.now() - start), phase: '选项余量回读', responseBody: { code: body?.code } })
    flowExpect(response.ok() && Number(body?.code) === 0, '公开选项余量必须独立回读成功').toBe(true)
    return Object.fromEntries((body.data?.items ?? []).filter(item => Number(item.common_config?.option_quota?.enabled) === 1)
      .map(item => [item.item_key, Object.fromEntries((item.option?.choices ?? []).map(choice => [choice.value, choice.remaining_quantity]))]))
  } finally { await context.close() }
}

export async function editChoiceSupplements(page, before, supplements) {
  const updated = {}
  for (const [itemKey, options] of Object.entries(supplements ?? {})) {
    const item = before.items.find(entry => entry.item_key === itemKey)
    flowExpect(item && ['radio', 'checkbox'].includes(item.type_code), '补充文字必须属于原答卷中的选择题').toBeTruthy()
    const field = page.locator(`[data-item-key=${JSON.stringify(itemKey)}]`).first()
    updated[itemKey] = {}
    for (const [value, previous] of Object.entries(options)) {
      const choice = item.option?.choices?.find(entry => entry.value === value)
      flowExpect(choice, '补充选项必须保留稳定身份').toBeTruthy()
      const input = field.locator('[data-choice-supplement] input').filter({ visible: true })
      const candidates = await input.all()
      let target
      for (const candidate of candidates) if (await candidate.inputValue() === previous) {
        flowExpect(target === undefined, '原补充文字必须唯一定位一个已选选项').toBe(true)
        target = candidate
      }
      flowExpect(target, '编辑态必须回显本次公开填写的原补充文字').toBeTruthy()
      const text = `编辑后补充：${previous}`
      flowExpect([...text].length <= 1000, '编辑样本必须保持合法补充长度').toBe(true)
      await target.fill(text)
      await expect(target, '修改后的补充文字应在编辑控件回显').toHaveValue(text)
      updated[itemKey][value] = text
    }
  }
  return updated
}

export function expectedSupplementEditSnapshot(before, supplements) {
  const result = structuredClone(before)
  for (const [itemKey, values] of Object.entries(supplements ?? {})) {
    const item = result.items.find(entry => entry.item_key === itemKey)
    flowExpect(item, '补充编辑必须属于原始答案快照').toBeTruthy()
    let updated = 0
    const visit = value => {
      if (!value || typeof value !== 'object') return
      if (Object.hasOwn(value, 'supplements')) {
        for (const [option, text] of Object.entries(values)) {
          flowExpect(Object.hasOwn(value.supplements, option), '只能修改原来已有的已选补充信息').toBe(true)
          value.supplements[option] = text
        }
        updated += 1
      }
      for (const [key, child] of Object.entries(value)) if (key !== 'supplements') visit(child)
    }
    visit(item.value); visit(item.answer)
    flowExpect(updated, '答案快照必须包含待更新的补充文字').toBeGreaterThan(0)
  }
  return result
}

const SORT_HEADERS = [
  ['created_at', /^(?:填报时间|填報時間|Submitted At)$/i],
  ['updated_at', /^(?:更新时间|更新時間|Updated At|Update Time)$/i],
  ['revision_no', /^(?:版本号|版本號|Version)$/i],
  ['special_code', /^(?:特殊编号|特殊編號|Special Number)$/i],
  ['source', /^(?:来源|來源|Source)$/i],
]

export function assertSortedRows(rows, field, descending = false) {
  flowExpect(rows.length, '排序验证需要至少两份真实提报').toBeGreaterThanOrEqual(2)
  const values = rows.map(row => row[field])
  if (field === 'total_score') {
    flowExpect(values.every(value => value === null || (typeof value === 'string' && /^-?\d+\.\d{2}$/.test(value))),
      '计分列表必须区分两位小数总分和未计分').toBe(true)
    const expected = values.slice().sort((a, b) => {
      if (a === null || b === null) return Number(a === null) - Number(b === null)
      return descending ? Number(b) - Number(a) : Number(a) - Number(b)
    })
    flowExpect(values, '总分必须按数值排序，未计分始终排在最后').toEqual(expected)
    return
  }
  expect(values.every(value => value !== undefined && value !== null), `${field}排序字段必须存在`).toBe(true)
  const compare = (a, b) => field === 'revision_no' ? Number(a) - Number(b) : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
  expect(values.every((value, i) => i === 0 || (descending ? compare(values[i - 1], value) >= 0 : compare(values[i - 1], value) <= 0)),
    `${field}必须按真实值${descending ? '降序' : '升序'}排列`).toBe(true)
}

export async function inspectSubmissionSorting(page, { apiBaseUrl, formId, includeScores = false, logger = () => undefined }) {
  const path = `${new URL(apiBaseUrl).pathname.replace(/\/$/, '')}/be/form/${formId}/submission`
  const captures = []
  const headers = includeScores ? [...SORT_HEADERS, ['total_score', /^(总分|總分|Total score)$/i]] : SORT_HEADERS
  for (const [field, title] of headers) {
    const header = page.locator('main table thead th').filter({ has: page.locator('.arco-table-th-title').filter({ hasText: title }) })
    await flowExpect(header, `${field}排序表头必须唯一`).toHaveCount(1)
    await flowExpect(header.locator('.arco-table-sorter'), `${field}必须显示真实排序控件`).toBeVisible()
    // Each column is restored to unsorted after the two directions so later
    // filters and the next column keep the original script's ordering contract.
    for (const [sort, descending] of [[field, false], [`-${field}`, true], ['', false]]) {
      const pending = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).origin === new URL(apiBaseUrl).origin
        && new URL(response.url()).pathname === path
        && (new URL(response.url()).searchParams.get('sort') ?? '') === sort,
      { timeout: scaleTimeout(30_000) })
      pending.catch(() => undefined)
      await clickWhenReady(header.locator('.arco-table-cell-with-sorter'))
      const response = await pending
      const body = await response.json()
      flowExpect(response.ok() && Number(body?.code) === 0, `${field} UI 排序必须成功`).toBe(true)
      const rows = body.data?.list
      flowExpect(Array.isArray(rows), '排序接口必须返回提报数组').toBe(true)
      if (!sort) continue
      assertSortedRows(rows, field, descending)
      const rendered = page.locator('main table tbody tr').filter({ has: page.locator('td') })
      await flowExpect(rendered, '排序后页面行数应与接口一致').toHaveCount(rows.length)
      const columnIndex = await header.evaluate(element => Array.from(element.parentElement.children).indexOf(element))
      for (const [index, row] of rows.entries()) {
        const displayed = field === 'source' ? row.source_text : row[field]
        const text = field === 'total_score' && displayed === null ? /^(未计分|未計分|Not scored)$/i
          : displayed === '' || displayed == null ? '-' : String(displayed)
        const cell = rendered.nth(index).locator('td').nth(columnIndex)
        const value = field === 'created_at'
          ? cell.locator(SUBMISSION_TIME_VALUE_SELECTOR)
            .or(cell.filter({ hasNot: page.locator('.reply-submitted-at') }))
          : cell
        await expect(value,
          `${field}排序后第 ${index + 1} 行必须显示接口的对应字段值`).toHaveText(text)
      }
      captures.push({ field, sort, rows: rows.length })
    }
  }
  logger('success', '提报列表已通过表头升降序操作与页面行序回读', { captures })
  return captures
}
