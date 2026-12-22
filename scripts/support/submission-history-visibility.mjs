import { expect } from './recorded-expect.mjs'
import { expect as flowExpect } from './environment-timeouts.mjs'

export async function publishedFieldVisibility(readRevision) {
  const history = await readRevision()
  const current = Number(history?.current_revision_no)
  const versions = history?.revisions?.map(row => Number(row.revision_no)) ?? []
  flowExpect(versions, '发布历史应包含当前正式版本').toContain(current)
  flowExpect(versions.every(n => Number.isSafeInteger(n) && n > 0 && n <= current),
    '只允许读取当前及之前的已发布版本').toBe(true)
  const evidence = { current, inspected: [], scoringRevision: null, numberingRevision: null }
  for (const revision of [...new Set(versions)].sort((a, b) => b - a)) {
    const result = await readRevision(revision)
    flowExpect(Number(result?.revision_no), '快照版本必须匹配请求版本').toBe(revision)
    const schema = result?.snapshot?.form_schema
    flowExpect(schema, '发布快照必须包含表单配置').toBeTruthy()
    evidence.inspected.push(revision)
    if (Number(schema.ext_config?.has_scoring) === 1) evidence.scoringRevision ??= revision
    const numbering = schema.submitted_config?.special_code?.auto_generate_special_code
    if (Number(numbering?.enabled) === 1) evidence.numberingRevision ??= revision
    if (evidence.scoringRevision && evidence.numberingRevision) break
  }
  return evidence
}

const visibilityKeys = ['show_total_score', 'show_special_code']

export function usesLegacySubmissionVisibility(list, detail) {
  return [list, detail].every(data => data && typeof data === 'object'
    && !visibilityKeys.some(key => Object.hasOwn(data, key)))
    && !Object.hasOwn(list, 'has_feishu_records')
}

export async function inspectPublishedVisibility(page, { apiBaseUrl, formId, authorization, list, detail }) {
  for (const [label, data] of [['提报列表', list], ['提报详情', detail]]) {
    for (const key of visibilityKeys) {
      flowExpect(typeof data?.[key], `${label}必须返回布尔字段 ${key}`).toBe('boolean')
    }
  }
  const root = new URL(`be/form/${encodeURIComponent(formId)}/revisions`, apiBaseUrl.replace(/\/+$/, '') + '/')
  const evidence = await publishedFieldVisibility(async revision => {
    const url = revision ? root.href + '/' + revision : root.href
    const result = await page.evaluate(async ({ url, authorization }) => {
      const response = await fetch(url, { headers: { Authorization: authorization }, redirect: 'error' })
      const body = await response.json()
      return { ok: response.ok, code: body.code, data: body.data }
    }, { url, authorization })
    flowExpect(result.ok && Number(result.code) === 0, `读取发布历史 ${revision ?? '列表'} 应成功`).toBe(true)
    return result.data
  })
  for (const [label, data] of [['提报列表', list], ['提报详情', detail]]) {
    expect(data.show_total_score, `${label}总分可见性应与历次发布配置一致`).toBe(Boolean(evidence.scoringRevision))
    expect(data.show_special_code, `${label}自动编号可见性应与历次发布配置一致`).toBe(Boolean(evidence.numberingRevision))
  }
  return evidence
}
