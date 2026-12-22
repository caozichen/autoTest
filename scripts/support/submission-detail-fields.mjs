import { expect } from './recorded-expect.mjs'
import { expect as flowExpect } from './environment-timeouts.mjs'

const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const SUBMISSION_REMARK_TAB_LABEL = /^\s*(?:备注|備註|Remarks)(?:\s*(?:\(\d+\)|（\d+）))?\s*$/i
export const SUBMISSION_CHANGE_DETAILS_TAB_LABEL = /^\s*(?:变更详情|變更詳情|Change Details)(?:\s*(?:\(\d+\)|（\d+）))?\s*$/i
export const SUBMISSION_AUTO_NUMBER_LABEL = /^(?:自动编号|自動編號|Auto number)$/i

export async function assertDetailAutoNumber(scope, data) {
  if (typeof data?.show_special_code !== 'boolean') return
  const row = scope.locator('.reply-section--system .reply-kv__row').filter({
    has: scope.page().locator('.reply-kv__label').filter({ hasText: SUBMISSION_AUTO_NUMBER_LABEL }),
  })
  if (data.show_special_code) {
    await expect(row, '启用过自动编号的提报详情应显示编号行').toBeVisible()
    await expect(row.locator('.reply-kv__value'), '详情自动编号应与接口一致').toHaveText(data.submission?.special_code || '-')
  } else {
    await expect(row, '从未启用自动编号的提报详情应隐藏编号行').toHaveCount(0)
  }
}

export function buildAdminApiPath(apiPathPrefix, resourcePath) {
  const normalizedPrefix = String(apiPathPrefix || '').replace(/^\/+|\/+$/g, '')
  const normalizedResourcePath = String(resourcePath || '').replace(/^\/+/, '')
  return `${normalizedPrefix ? `/${normalizedPrefix}` : ''}/${normalizedResourcePath}`
}

export function isTargetFeedbackReadRequest(request, { origin, formId, submissionId, apiPathPrefix = '/api' }) {
  if (request.method() !== 'PUT' || request.postData() !== null) return false
  const url = new URL(request.url())
  const pathname = buildAdminApiPath(
    apiPathPrefix,
    `/be/form/${encodeURIComponent(formId)}/submission/${encodeURIComponent(submissionId)}/read`,
  )
  return url.origin === origin && url.pathname === pathname && !url.search
}

export async function assertDetailChoiceSupplements(page, items, supplements) {
  for (const [itemKey, texts] of Object.entries(supplements)) {
    const item = items.find(entry => entry.item_key === itemKey)
    flowExpect(item, `补充说明题目 ${itemKey} 应存在于答卷详情`).toBeTruthy()
    // The detail DOM exposes the question label but not its item_key.
    const title = item.item_label ?? item.itemLabel ?? item.label ?? item.title ?? itemKey
    const row = page.locator('.reply-section--response .reply-kv__row:not([data-group-code]), .reply-section--response .reply-kv__row[data-group-code=""]')
      .filter({ has: page.locator('.reply-kv__value') })
      .filter({ has: page.locator('.reply-kv__label').and(page.getByText(title, { exact: true })) })
    await expect(row, `详情应唯一显示补充说明题目“${title}”`).toHaveCount(1)
    for (const [value, text] of Object.entries(texts)) {
      const choice = item.option?.choices?.find(option => String(option.value) === value)
      flowExpect(choice, `题目 ${itemKey} 应包含选项 ${value}`).toBeTruthy()
      const label = String(choice.name ?? '').trim() || value
      const optionLabel = row.locator('.reply-kv__choice > div:first-child').and(page.getByText(label, { exact: true }))
      const supplement = optionLabel.locator('..').locator('.reply-kv__supplement-text')
      await expect(supplement, `“${title}”选项“${label}”的补充说明应可见`).toBeVisible()
      await expect(supplement, `“${title}”选项“${label}”应显示对应的完整补充说明`).toHaveText(text)
    }
  }
}

export function parseDetailReference(reference) {
  const match = String(reference).match(/^(.*?)(?:\[(\d+)\])?$/)
  return { label: match[1].trim(), occurrence: match[2] ? Number(match[2]) : null }
}

// The keys remain readable aliases; identity no longer depends on DOM row order.
export function parseFieldIdentities(value, fields = {}) {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('SUBMISSION_ASSERTIONS.fieldIdentities 必须是字段身份对象')
  }
  return Object.fromEntries(Object.entries(value).map(([reference, identity]) => {
    if (!Object.hasOwn(fields, reference) || !identity || typeof identity !== 'object' || Array.isArray(identity)
      || Object.keys(identity).some(key => !['itemKey', 'groupCode', 'groupIndex'].includes(key))
      || typeof identity.itemKey !== 'string' || !/^[\w-]+$/.test(identity.itemKey)
      || typeof identity.groupCode !== 'string' || !/^[\w-]*$/.test(identity.groupCode)
      || (identity.groupCode ? !Number.isSafeInteger(identity.groupIndex) || identity.groupIndex < 1 : identity.groupIndex !== null)) {
      throw new Error(`SUBMISSION_ASSERTIONS.fieldIdentities.${reference} 必须引用已有字段及有效题目、题组身份`)
    }
    return [reference, { ...identity }]
  }))
}

export function contactFieldIdentities(fieldKeys) {
  return {
    '姓名[1]': { itemKey: fieldKeys.username, groupCode: '', groupIndex: null },
    '姓名[2]': { itemKey: fieldKeys.groupUsername, groupCode: fieldKeys.fieldGroup, groupIndex: 1 },
  }
}

export async function detailFieldRows(page, reference, { scope = page, identity } = {}) {
  const { label, occurrence } = parseDetailReference(reference)
  const labelPattern = /^(?:姓名|Name)$/i.test(label) ? '(?:姓名|Name)' : escapeRegExp(label)
  const rows = scope.locator('.reply-kv__row:has(> .reply-kv__value)')
  await flowExpect(rows.first(), '详情答案应完成渲染后再定位目标字段').toBeVisible()
  const groupedRows = rows.locator('xpath=self::*[@data-group-code and string-length(@data-group-code)>0]')
  const exact = rows.filter({ has: page.locator('.reply-kv__label').filter({ hasText: new RegExp(`^\\s*${labelPattern}\\s*$`, 'i') }) })
  // Old deployments have no group attributes. Keep their ordinal inputs working;
  // once group metadata exists, a missing group must never fall back to another row.
  if (await groupedRows.count() === 0) return occurrence === null ? exact : exact.nth(occurrence - 1)
  if (identity?.groupCode || (!identity && occurrence !== null && occurrence > 1)) {
    const group = identity
      ? groupedRows.and(scope.locator(`[data-group-code=${JSON.stringify(identity.groupCode)}][data-group-index=${JSON.stringify(String(identity.groupIndex))}]`))
      : groupedRows.and(scope.locator(`[data-group-index=${JSON.stringify(String(occurrence - 1))}]`))
    return group.filter({ has: page.locator('.reply-kv__label').filter({ hasText: new RegExp(`(?:^|\\s/\\s)${labelPattern}\\s*$`, 'i') }) })
  }
  if (identity || occurrence === 1) return exact.and(scope.locator('.reply-kv__row:not([data-group-code]), .reply-kv__row[data-group-code=""]'))
  return exact
}

const CONTACT_TYPES = new Set(['username', 'mobile', 'email', 'idcard', 'landlinephone', 'address', 'birthday'])

export async function inspectDetailSections(page, scope, data, layout, expectedChannel, groupIndex = 1, { legacyChannel = false } = {}) {
  const submission = data.submission ?? data
  const items = data.items ?? submission.items ?? []
  const channel = submission.channel
  const channelItem = items.find(item => item.item_key === 'channel')
  if (expectedChannel) {
    expect(channel?.code, '详情渠道编码应匹配本次分享链接').toBe(expectedChannel.code)
    expect(channel?.title, '详情渠道名称应匹配本次发布配置').toBe(expectedChannel.title)
    expect(channelItem?.value?.map(entry => entry.answer) ?? [], '渠道原始答案应保留编码').toContain(expectedChannel.code)
  }
  const title = expectedChannel?.title || (channel?.code && (channel.title?.trim() || channel.code))
  if (layout === 'page' && title) {
    const label = channelItem?.item_label ?? channelItem?.label ?? channelItem?.title ?? 'channel'
    const system = scope.locator('.reply-section--system')
    const row = system.locator('.reply-kv__row').filter({
      has: page.locator('.reply-kv__label').and(page.getByText(label, { exact: true })),
    })
    await expect(row, '系统信息应唯一显示渠道').toHaveCount(1)
    const channelCode = expectedChannel?.code ?? channel?.code
    if (legacyChannel && channelCode) {
      const accepted = new RegExp(`^(?:${escapeRegExp(title)}|${escapeRegExp(channelCode)})$`)
      await expect(row.locator('.reply-kv__value'), '旧版详情应显示正确的渠道名称或编码').toHaveText(accepted)
    } else {
      await expect(row.locator('.reply-kv__value'), '详情应优先显示渠道名称').toHaveText(title)
    }
  }

  const drawer = layout === 'contact'
  const section = scope.locator(drawer ? '.reply-section--contact' : '.reply-section--response')
  const contacts = items.filter(item => CONTACT_TYPES.has(String(item.type_code ?? item.typeCode).replaceAll('_', '').toLowerCase()))
  const grouped = contacts.some(item => item.group_code)
  const counts = new Map()
  for (const item of contacts) {
    const label = item.item_label ?? item.itemLabel ?? item.label ?? item.title
    if (!label) continue
    const group = item.group_code ?? ''
    const index = Number(item.group_index ?? 1)
    // 联系人抽屉仅展示当前实例，独立详情页保留题组属性。
    if (drawer && grouped && (!group || index !== groupIndex)) continue
    const key = JSON.stringify([label, drawer ? '' : group, !drawer && group ? index : null])
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const [key, count] of counts) {
    const [label, group, index] = JSON.parse(key)
    const rows = section.locator('.reply-kv__row').filter({
      has: page.locator('.reply-kv__label').filter({ hasText: new RegExp('(?:^|\\s/\\s)' + escapeRegExp(label) + '$') }),
    })
    const matches = group
      ? rows.and(scope.locator('[data-group-code=' + JSON.stringify(group) + '][data-group-index="' + index + '"]'))
      : rows.and(scope.locator('.reply-kv__row:not([data-group-code]), .reply-kv__row[data-group-code=""]'))
    await expect(matches, `联系人字段“${label}”应在${group || '非题组区域'}显示正确次数`).toHaveCount(count)
  }
  if (drawer) {
    await expect(section.locator('.reply-kv__row'), '联系人抽屉不能混入其他实例或普通题目')
      .toHaveCount([...counts.values()].reduce((sum, n) => sum + n, 0))
  }
  return { contactGroups: counts.size, channelChecked: Boolean(title && !drawer) }
}
