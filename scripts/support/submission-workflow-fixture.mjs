import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { throwIfRunAborted } from '../playwright-run-control.mjs'

const ADMIN_ORIGINS = new Map([
  ['TEST', 'https://lx.admin.lingxi.tech'],
  ['CN_PROD', 'https://prodcntest.admin.lingxi360.com'],
  ['HK_PROD', 'https://prodtest.admin.lxi.hk'],
])

export function supportsSubmissionWorkflow({ environmentCode, siteBaseUrl, apiBaseUrl }) {
  const origin = ADMIN_ORIGINS.get(environmentCode)
  if (!origin) return false
  try {
    const site = new URL(siteBaseUrl)
    const api = new URL(apiBaseUrl)
    return site.protocol === 'https:' && site.origin === origin && api.origin === origin
      && api.pathname.replace(/\/+$/, '') === '/api' && !api.search && !api.hash
  } catch {
    return false
  }
}

async function readBusiness(response, label) {
  const body = await response.json()
  expect(response.ok(), label + ' HTTP 应成功').toBe(true)
  expect(Number(body.code), label + '业务码应为 0').toBe(0)
  flowExpect(response.ok() && Number(body.code) === 0,
    label + '应成功，实际业务码 ' + body.code + ' ' + (body.message ?? '')).toBe(true)
  return body.data
}

function normalizeItem({ required, ...item }, index) {
  const ruleConfig = required ? { ...item.rule_config, required: { enabled: 1 } } : item.rule_config ?? {}
  return {
    group_code: '',
    description: '',
    sort: index + 1,
    hidden: 2,
    private: 2,
    validation_message: '',
    predefined_value: [],
    placeholder: '',
    option: {},
    common_config: {},
    ...item,
    rule_config: ruleConfig,
  }
}

export async function createSubmissionWorkflowFixture({ request, environmentCode, siteBaseUrl, apiBaseUrl,
  headers, title, items, signal, logger = () => {} }) {
  if (!supportsSubmissionWorkflow({ environmentCode, siteBaseUrl, apiBaseUrl })) {
    throw new Error('反馈专项需要 TEST、CN_PROD 或 HK_PROD 对应的同源后台 Web 与 /api 地址')
  }
  const endpoint = `${new URL(apiBaseUrl).origin}/api/be/form`
  if (!title?.startsWith('AutoTest ') || !items?.length) throw new Error('反馈专项需要本轮生成的 AutoTest 表单名称和题目')
  const options = { headers, timeout: scaleTimeout(30_000) }
  let formUrl
  async function formDetail() {
    const data = await readBusiness(await request.get(formUrl, options), '专项表单独立回读')
    flowExpect(data?.form?.title, '专项表单详情名称应匹配本次创建记录').toBe(title)
    return data.form
  }
  async function dispose() {
    if (!formUrl) return
    const form = await formDetail()
    if (form.status === 'archived') return
    if (form.status === 'draft') {
      await readBusiness(await request.delete(formUrl, options), '清理本次专项草稿')
    } else {
      flowExpect(form.status, '清理仅允许归档本次已发布的专项表单').toBe('published')
      const result = await readBusiness(await request.post(formUrl + '/archive', options), '归档本次专项表单')
      expect(result?.status, '专项表单归档响应应记录终态').toBe('archived')
      expect((await formDetail()).status, '专项表单归档后应独立回读为已归档').toBe('archived')
    }
  }

  try {
    throwIfRunAborted(signal)
    const data = await readBusiness(await request.post(endpoint, { ...options, data: { title } }), '创建反馈专项普通表单')
    const formId = String(data?.id ?? '')
    flowExpect(formId, '创建专项表单应返回有效 ID').toMatch(/^[a-z0-9-]+$/i)
    formUrl = endpoint + '/' + encodeURIComponent(formId)
    const draft = await formDetail()
    const revisionNo = Number(draft.draft_revision_no ?? data.current_revision_no)
    flowExpect(revisionNo, '专项表单应有初始草稿版本').toBe(1)
    throwIfRunAborted(signal)
    await readBusiness(await request.put(formUrl + '/items', { ...options, data: {
      revision_no: revisionNo, title, items: items.map(normalizeItem),
      expected_edit_token: draft.edit_token,
    } }), '保存专项表单题目')
    const edited = await formDetail()
    throwIfRunAborted(signal)
    await readBusiness(await request.post(formUrl + '/publish', { ...options, data: {
      revision_no: revisionNo, expected_edit_token: edited.edit_token,
    } }), '发布专项表单')
    const published = await formDetail()
    flowExpect(published.status, '反馈专项应使用已发布普通表单').toBe('published')
    expect(Number(published.current_revision_no), '独立回读应匹配本次发布版本').toBe(revisionNo)
    async function submitAnswer(submitData) {
      throwIfRunAborted(signal)
      const response = await request.post(`${formUrl}/submission`, { ...options, data: submitData })
      const submission = await readBusiness(response, '写入本次专项后台反馈')
      const submissionId = String(submission?.submission_id ?? submission?.id ?? '')
      flowExpect(submissionId, '后台创建专项反馈应返回有效 ID').toMatch(/^[a-z0-9-]+$/i)
      return submissionId
    }
    return { formId, revisionNo, submitAnswer, dispose }
  } catch (error) {
    await dispose().catch(cleanup => logger('warning', '专项准备失败后未能清理表单', {
      formId: formUrl?.split('/').at(-1), error: cleanup.message,
    }))
    throw error
  }
}
