import { expect } from './recorded-expect.mjs'
import { expect as flowExpect } from './environment-timeouts.mjs'

const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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
