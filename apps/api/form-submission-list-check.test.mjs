import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_REQUEST_PATH,
  buildListUrl,
  createFuzzyProbe,
  inspectListResponse,
  isContactListResponse,
  isSubmissionListResponse,
  isTargetFeedbackReadRequest,
  normalizeRequestPath,
  parseSubmissionAssertions,
  resolveListContext,
  rowValuesByHeader,
} from '../../scripts/form-submission-list-check.ui.spec.mjs'
import { submissionSortFields } from '../../scripts/support/submission-management-enhancements.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { executeRegisteredScript } from './script-runner.mjs'
import {
  BASIC_SUBMISSION_FIELDS,
  ONE_PIXEL_PNG,
  SEARCHABLE_SUBMISSION_FIELDS,
  SUBMISSION_SEARCH_FIELDS,
  createSubmissionDetailHtml,
  createSubmissionListFixture,
  createSubmissionListHtml,
  filterContactRecords,
  filterSubmissionRecords,
} from './support/form-submission-list-check-fixture.mjs'

const SCRIPT_ID = 'form-submission-list-check'

async function listen(server) {
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务器没有可用端口')
  return `http://127.0.0.1:${address.port}`
}

async function close(server) {
  await new Promise((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose())
  })
}

function sendJson(response, body, statusCode = 200) {
  response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function sendHtml(response, html) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(html)
}

function fakeResponse({ method = 'GET', url, status = 200, body = {} }) {
  return {
    request: () => ({ method: () => method }),
    url: () => url,
    status: () => status,
    ok: () => status >= 200 && status < 400,
    text: async () => JSON.stringify(body),
    json: async () => body,
  }
}

function responseWithRecords(baseResponse, records) {
  return {
    ...baseResponse,
    data: {
      ...baseResponse.data,
      list: records,
      meta: {
        ...baseResponse.data?.meta,
        total: records.length,
      },
    },
  }
}

function canonicalFilterKey(key) {
  return key.replace(/\[\]$/, '').replace(/\[\d+\]$/, '')
}

function filterKeys(url) {
  return [...new Set(
    [...url.searchParams.keys()]
      .filter((key) => key.startsWith('filter['))
      .map(canonicalFilterKey),
  )]
}

function requestUrl(entry) {
  return new URL(entry.path, 'http://fixture.local')
}

function answerFor(fixture, itemKey) {
  return String(
    fixture.record.answers.find((answer) => answer.item_key === itemKey)?.answer ?? '',
  )
}

function failureAssertions(result) {
  return result.assertions.filter(({ status }) => status === 'failed')
}

async function createFixtureRun(t, {
  scenario = 'success',
  locale = 'zh-TW',
  submissionFailureFilterKey = '',
  submissionFailureStatuses = [],
  submissionBusinessFailureFilterKey = '',
  assertionMode = 'full',
  extendedFields = false,
  preparedSamples = false,
  missingPreparedSamples = false,
  detailPresentation = 'page',
  detailMismatch = '',
  feedbackReadPresentation = '',
  choiceDropdownBehavior = '',
  channelDropdownBehavior = '',
  remarkAddControl = '',
  submissionTab = '',
  adminLocale = 'zh-CN',
} = {}) {
  const fixture = createSubmissionListFixture({
    formId: `list-check-${scenario}`,
    submissionId: `submission-${scenario}-001`,
    title: `自动化测试全题型表单-${scenario}-1788940800000`,
    primaryContactName: `自动化测试用户${scenario}3858`,
    groupContactName: `题组联系人${scenario}3859`,
  })
  const token = `Bearer submission-list-${scenario}-sensitive-token`
  const feedbackRead = Boolean(feedbackReadPresentation)
  if (feedbackRead) {
    fixture.record.is_read = false
    fixture.submissionResponse.data.unread_count = 1
  }
  if (preparedSamples) {
    fixture.detailResponse.data.channel = { code: 'runChannel4291', title: '测试渠道' }
    fixture.detailResponse.data.items.push({ item_key: 'channel', item_label: '渠道', value: [{ answer: 'runChannel4291' }] })
  }
  if (extendedFields) {
    fixture.additionalSearchFields = [
      { key: 'filter[channel]', basicKey: 'dyn_channel', itemKey: 'channel', label: 'channel', kind: 'text' },
      { key: 'filter[remark]', basicKey: 'dyn_remark', itemKey: 'remark', label: '备注信息', kind: 'text' },
    ]
    fixture.record.answers.push({ item_key: 'remark', answer: '新增备注完整检索样本' })
    if (preparedSamples && !missingPreparedSamples) fixture.record.answers.find(item => item.item_key === 'channel').answer = 'runChannel4291'
  }
  const artifactRoot = await mkdtemp(join(tmpdir(), `autotest-submission-list-${scenario}-`))
  const observedRequests = []
  let failedSearchUrl
  let failureCount = 0
  let listDocumentCount = 0
  let contactDateSearchSeen = false
  let lateContactResetCompleted = false

  const server = createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://fixture.local')
    observedRequests.push({
      method: request.method || 'GET',
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.authorization,
    })
    try {
      if (
        request.method === 'GET'
        && url.pathname === '/form-activity/submission/preview'
        && url.searchParams.get('id') === fixture.formId
      ) {
        listDocumentCount += 1
        if (scenario === 'navigation-failure') {
          request.socket.destroy()
          return
        }
        let html = createSubmissionListHtml({
          fixture,
          locale,
          resourcePath: scenario === 'resource-failure'
            ? '/fixture-assets/missing-submission-list.css'
            : '/fixture-assets/submission-list.css',
          injectWriteRequest: scenario === 'write-request' && listDocumentCount === 1,
          detailPresentation,
          feedbackReadPresentation,
          choiceDropdownBehavior,
          channelDropdownBehavior,
          remarkAddControl,
          submissionTab,
        })
        if (scenario === 'slow-checkbox-navigation') {
          html = html.replace('</body>', `<script>
            document.addEventListener('change', (event) => {
              if (!event.target.matches('.basic-setting-list input')) return
              if (event.target.value.startsWith('dyn_landlinePhone_')) {
                void fetch('/api/be/checkbox-ready', { headers: { Authorization: localStorage.getItem('token') || '' } })
                return
              }
              if (!event.target.value.startsWith('dyn_address_')) return
              window.location.href = '/fixture-assets/checkbox-navigation?checked=' + event.target.checked
            })
          </script></body>`)
        }
        sendHtml(response, html)
        return
      }
      if (
        request.method === 'GET'
        && url.pathname === `/form-activity/submission/preview/reply/${fixture.submissionId}`
        && url.searchParams.get('fid') === fixture.formId
      ) {
        sendHtml(response, createSubmissionDetailHtml({ fixture, locale }))
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}`) {
        sendJson(response, fixture.formResponse)
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}/tab-counts`) {
        sendJson(response, fixture.tabCountsResponse)
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}/revisions`) {
        sendJson(response, { code: 0, data: { current_revision_no: 1, revisions: [{ revision_no: 1 }] } })
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}/revisions/1`) {
        sendJson(response, { code: 0, data: { revision_no: 1, snapshot: {
          form_schema: { ext_config: { has_scoring: 2 }, submitted_config: {} },
        } } })
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}/submission`) {
        if (submissionFailureFilterKey && filterKeys(url).includes(submissionFailureFilterKey)) {
          failedSearchUrl ??= request.url
          if (request.url === failedSearchUrl && failureCount < submissionFailureStatuses.length) {
            sendJson(response, { code: 50301, message: 'fixture submission search failed' },
              submissionFailureStatuses[failureCount++])
            return
          }
        }
        if (
          submissionBusinessFailureFilterKey
          && filterKeys(url).includes(submissionBusinessFailureFilterKey)
        ) {
          sendJson(response, { code: 40901, message: 'fixture submission business failure' })
          return
        }
        const records = filterSubmissionRecords(url, [fixture.record], fixture.additionalSearchFields)
        sendJson(response, responseWithRecords(fixture.submissionResponse, records))
        return
      }
      if (request.method === 'GET' && url.pathname === `/api/be/form/${fixture.formId}/contact`) {
        const contacts = filterContactRecords(url, fixture.contacts)
        if (filterKeys(url).includes('filter[created_at_between]')) contactDateSearchSeen = true
        if (scenario === 'slow-final-contact' && contactDateSearchSeen && filterKeys(url).length === 0) {
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          response.flushHeaders()
          setTimeout(() => {
            lateContactResetCompleted = true
            response.end(JSON.stringify(responseWithRecords(fixture.contactResponse, contacts)))
          }, 2600)
          return
        }
        sendJson(response, responseWithRecords(fixture.contactResponse, contacts))
        return
      }
      if (
        request.method === 'GET'
        && url.pathname === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`
      ) {
        const detail = structuredClone(fixture.detailResponse)
        if (feedbackRead) detail.data.is_read = fixture.record.is_read
        if (detailMismatch === 'submission') detail.data.id = 'another-submission'
        if (detailMismatch === 'form') detail.data.form_id = 'another-form'
        if (detailPresentation === 'drawer') {
          detail.data = {
            submission: detail.data,
            show_total_score: detail.data.show_total_score,
            show_special_code: detail.data.show_special_code,
            requested_submission_id: fixture.submissionId,
            requested_form_id: fixture.formId,
          }
        }
        sendJson(response, detail)
        return
      }
      if (feedbackRead && request.method === 'PUT'
        && url.pathname === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}/read`) {
        fixture.record.is_read = true
        fixture.submissionResponse.data.unread_count = 0
        sendJson(response, { code: 0, data: { unread_count: 0 } })
        return
      }
      if (
        request.method === 'PATCH'
        && url.pathname === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`
      ) {
        sendJson(response, { code: 0, message: 'fixture write should be rejected by the checker' })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/be/checkbox-ready') {
        setTimeout(() => sendJson(response, { code: 0, data: {} }), 2000)
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/be/choice-options-ready') {
        setTimeout(() => sendJson(response, { code: 0, data: {} }), 6500)
        return
      }
      if (request.method === 'GET' && url.pathname === '/fixture-assets/checkbox-navigation') {
        // HTTP 204 ends the attempted navigation while retaining the current document.
        setTimeout(() => { response.writeHead(204); response.end() }, 3500)
        return
      }
      if (request.method === 'GET' && url.pathname === '/fixture-assets/detail-image.png') {
        setTimeout(() => {
          response.writeHead(200, { 'Content-Type': 'image/png' })
          response.end(ONE_PIXEL_PNG)
        }, 200)
        return
      }
      if (request.method === 'GET' && url.pathname === '/fixture-assets/submission-list.css') {
        response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
        response.end(`
          [hidden] { display: none !important; }
          body { font-family: sans-serif; }
          .info-card, .filter-card, .list-card { margin: 12px; padding: 12px; }
          .arco-tabs-tab { display: inline-block; padding: 8px; cursor: pointer; }
          .filter-card-field { display: inline-block; margin: 4px; }
          .filter-card-label { display: block; }
          .arco-modal-wrapper { position: fixed; inset: 0; background: rgba(0, 0, 0, .1); }
          .arco-modal { margin: 20px auto; width: 900px; background: white; padding: 16px; }
          .field-group-content { display: grid; grid-template-columns: repeat(4, 1fr); }
          table { width: 100%; }
          :root { --danger-6: 229, 72, 77; }
          .reply-submitted-at { position: relative; display: inline-block; white-space: nowrap; }
          .reply-unread-dot {
            position: absolute;
            top: 50%;
            left: -12px;
            width: 6px;
            height: 6px;
            background-color: rgb(var(--danger-6));
            border-radius: 50%;
            transform: translateY(-50%);
          }
          .reply-unread-row > .arco-table-td { font-weight: 700; }
          ${scenario === 'detail-drawer-unread-no-bold' ? '.reply-unread-row > .arco-table-td:last-child { font-weight: 400; }' : ''}
        `)
        return
      }
      if (request.method === 'GET' && url.pathname === '/fixture-assets/missing-submission-list.css') {
        response.writeHead(503, { 'Content-Type': 'text/css; charset=utf-8' })
        response.end('fixture stylesheet unavailable')
        return
      }
      if (
        request.method === 'GET'
        && ['/fixture-assets/submission-list.png', '/favicon.ico'].includes(url.pathname)
      ) {
        response.writeHead(200, { 'Content-Type': 'image/png' })
        response.end(ONE_PIXEL_PNG)
        return
      }
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('not found')
    } catch (error) {
      sendJson(response, {
        code: 500,
        message: error instanceof Error ? error.message : String(error),
      }, 500)
    }
  })
  const siteBaseUrl = await listen(server)
  t.after(async () => {
    await close(server)
    await rm(artifactRoot, { recursive: true, force: true })
  })

  const result = await executeRegisteredScript({
    runId: `attempt-submission-list-${scenario}-001`,
    executionId: `execution-submission-list-${scenario}-001`,
    scriptId: SCRIPT_ID,
    context: {
      siteBaseUrl,
      apiBaseUrl: `${siteBaseUrl}/api`,
      requestPath: `/form-activity/submission/preview?id=${fixture.formId}`,
      variables: {
        ADMIN_LOCALE: adminLocale,
        FORM_ID: fixture.formId,
        SUBMISSION_ID: fixture.submissionId,
        SUBMISSION_ASSERTIONS: assertionMode === 'empty'
          ? '{}'
          : JSON.stringify({
              title: fixture.title,
              primaryContactName: fixture.primaryContactName,
              groupContactName: fixture.groupContactName,
              ...(preparedSamples ? { searchSamples: { channel: { code: 'runChannel4291', title: '测试渠道' }, remark: '新增备注完整检索样本' } } : {}),
              fields: {
                '姓名[1]': fixture.primaryContactName,
                '姓名[2]': fixture.groupContactName,
              },
              fieldIdentities: {
                '姓名[1]': { itemKey: 'cs_contact_name', groupCode: '', groupIndex: null },
                '姓名[2]': { itemKey: 'group_username_fixture', groupCode: 'field_group_fixture', groupIndex: 1 },
              },
            }),
      },
      authorizationOrigin: siteBaseUrl,
      extraHTTPHeaders: { Authorization: token },
    },
  }, { artifactRootDirectory: artifactRoot })

  return {
    result,
    fixture,
    token,
    artifactRoot,
    observedRequests,
    failedSearchUrl,
    listDocumentCount,
    lateContactResetCompleted,
  }
}

test('waits for the final contact reset response body before sealing network evidence', async t => {
  const { result, lateContactResetCompleted } = await createFixtureRun(t, { scenario: 'slow-final-contact' })
  assert.equal(lateContactResetCompleted, true)
  assert.equal(result.status, 'passed')
  assert.deepEqual(failureAssertions(result), [])
  assert.ok(result.apiResponses.every(entry => !entry.incomplete))
})

test('choice filtering waits beyond five seconds for option readiness and dismisses a multi-select popup', async t => {
  const { result, observedRequests } = await createFixtureRun(t, {
    scenario: 'slow-choice-options', extendedFields: true, preparedSamples: true,
    choiceDropdownBehavior: 'slow',
  })
  assert.equal(result.status, 'passed', [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
  assert.equal(result.result.successfulSubmissionSearchCount, result.result.submissionSearchCount)
  assert.ok(observedRequests.some(entry => requestUrl(entry).pathname === '/api/be/choice-options-ready'))
})

test('a missing choice remains a failure but its leftover popup cannot break subsequent choice filters', async t => {
  const { result, observedRequests, fixture } = await createFixtureRun(t, {
    scenario: 'missing-choice-option', extendedFields: true, preparedSamples: true,
    choiceDropdownBehavior: 'missing-first',
  })
  const failures = failureAssertions(result)
  assert.equal(result.status, 'partial')
  assert.ok(failures.length > 0)
  assert.ok(failures.every(entry => entry.name.includes('单项选择')), JSON.stringify(failures))
  assert.equal(result.result.successfulSubmissionSearchCount, result.result.submissionSearchCount - 1)
  assert.equal(result.result.successfulContactSearchCount, 3)
  for (const field of SEARCHABLE_SUBMISSION_FIELDS.filter(field => /^(checkbox|select)_/.test(field.itemKey))) {
    assert.ok(observedRequests.some(entry => requestUrl(entry).pathname === `/api/be/form/${fixture.formId}/submission`
      && filterKeys(requestUrl(entry)).includes(field.filterKey)), field.label)
  }
})

test('marks the target feedback read from its detail drawer and continues list checks without reloading', async t => {
  const { result, observedRequests, fixture, listDocumentCount } = await createFixtureRun(t, {
    scenario: 'detail-drawer',
    detailPresentation: 'drawer',
    feedbackReadPresentation: 'badge',
  })
  assert.equal(result.status, 'passed', [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
  assert.equal(result.result.detailPresentation, 'drawer')
  assert.equal(new URL(result.result.detailUrl).pathname, '/form-activity/submission/preview')
  assert.equal(listDocumentCount, 1)
  assert.equal(result.result.submissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
  assert.equal(result.result.contactSearchCount, 3)
  assert.equal(result.result.feedbackReadCount, 1)
  assert.equal(result.result.unexpectedMutationCount, 0)
  assert.equal(fixture.record.is_read, true)
  assert.ok(result.assertions.some(entry => entry.name === '关闭后提报详情抽屉应消失' && entry.status === 'passed'))
  assert.ok(observedRequests.some(entry => entry.path === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`))
  assert.ok(observedRequests.every(entry => !requestUrl(entry).pathname.includes('/preview/reply/')))
})

test('accepts the localized unread dot and bold row before opening the drawer and clears them after reading', async t => {
  const { result, fixture, listDocumentCount } = await createFixtureRun(t, {
    scenario: 'detail-drawer-unread-dot',
    detailPresentation: 'drawer',
    feedbackReadPresentation: 'dot',
  })
  assert.equal(result.status, 'passed', [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
  assert.equal(result.result.feedbackReadCount, 1)
  assert.equal(fixture.record.is_read, true)
  assert.equal(listDocumentCount, 1)
  for (const assertionName of [
    '未读反馈应显示红点',
    '未读反馈的所有单元格应加粗',
    '已读反馈应移除未读红点',
    '已读反馈的所有单元格应恢复常规字重',
  ]) {
    assert.ok(result.assertions.some(entry => entry.name === assertionName && entry.status === 'passed'), assertionName)
  }
})

test('rejects an unread dot row when one table cell is not bold', async t => {
  const { result, fixture } = await createFixtureRun(t, {
    scenario: 'detail-drawer-unread-no-bold',
    detailPresentation: 'drawer',
    feedbackReadPresentation: 'dot',
  })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /加粗/)
  assert.equal(fixture.record.is_read, false)
})

for (const detailMismatch of ['submission', 'form']) {
  test(`rejects a detail drawer with the wrong ${detailMismatch} id even when metadata contains the requested ids`, async t => {
    const { result } = await createFixtureRun(t, {
      scenario: `detail-drawer-wrong-${detailMismatch}`,
      detailPresentation: 'drawer',
      detailMismatch,
    })
    assert.equal(result.status, 'failed')
    assert.match(result.error, /答卷.*不匹配/)
    assert.ok(failureAssertions(result).some(entry => entry.name.includes(
      detailMismatch === 'submission' ? '答卷 ID 应与目标提报 ID 完全一致' : '答卷所属表单 ID 应与当前表单完全一致',
    )))
    assert.ok(!result.assertions.some(entry => entry.name === '关闭后提报详情抽屉应消失'))
  })
}

test('keeps checkbox selections and linked search fields while an unrelated navigation stalls', async t => {
  const { result, observedRequests } = await createFixtureRun(t, { scenario: 'slow-checkbox-navigation' })
  assert.equal(result.status, 'passed', [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
  assert.deepEqual(failureAssertions(result), [])
  assert.equal(result.result.basicFieldCount, BASIC_SUBMISSION_FIELDS.length - 1)
  assert.equal(result.result.submissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
  assert.ok(result.assertions.some(entry => entry.name === '基础字段“地址”应保持勾选' && entry.status === 'passed'))
  assert.ok(result.assertions.some(entry => entry.name === '勾选基础字段“地址”后对应检索字段应自动勾选' && entry.status === 'passed'))
  const addressChanges = observedRequests.map(requestUrl)
    .filter(url => url.pathname === '/fixture-assets/checkbox-navigation')
  assert.equal(addressChanges.length, 1, '地址只应被勾选一次，不能通过重试点击将它取消')
  assert.equal(addressChanges[0].searchParams.get('checked'), 'true')
})

test('resolves only the exact same-origin submission-list route and matching run identifiers', () => {
  assert.equal(DEFAULT_REQUEST_PATH, '/form-activity/submission/preview?id=4J02PQ')
  assert.equal(
    normalizeRequestPath(' form-activity/submission/preview?id=dynamic-form '),
    '/form-activity/submission/preview?id=dynamic-form',
  )
  assert.equal(
    buildListUrl(
      'https://example.test/admin',
      '/form-activity/submission/preview?id=dynamic-form',
    ),
    'https://example.test/form-activity/submission/preview?id=dynamic-form',
  )
  const listUrl = buildListUrl(
    'https://example.test/admin',
    '/form-activity/submission/preview?id=dynamic-form',
  )
  assert.deepEqual(resolveListContext(listUrl, {
    FORM_ID: 'dynamic-form',
    SUBMISSION_ID: 'dynamic-submission',
  }), {
    formId: 'dynamic-form',
    submissionId: 'dynamic-submission',
  })
  assert.throws(
    () => resolveListContext(listUrl, {
      FORM_ID: 'another-form',
      SUBMISSION_ID: 'dynamic-submission',
    }),
    /FORM_ID.*id.*不一致|id.*FORM_ID.*不一致/,
  )
  assert.throws(
    () => resolveListContext(listUrl, { FORM_ID: 'dynamic-form' }),
    /SUBMISSION_ID|提报 ID/,
  )
  assert.throws(
    () => resolveListContext(
      'https://example.test/unexpected/form-activity/submission/preview?id=dynamic-form',
      { FORM_ID: 'dynamic-form', SUBMISSION_ID: 'dynamic-submission' },
    ),
    /submission\/preview 路由|提报列表路由/,
  )
})

test('rejects unsafe submission-list request paths before Chrome is launched', () => {
  assert.throws(
    () => normalizeRequestPath('https://other.example.test/form-activity/submission/preview?id=form'),
    /必须是相对路径/,
  )
  assert.throws(
    () => normalizeRequestPath('/\\other.example.test/form-activity/submission/preview?id=form'),
    /不能包含反斜杠/,
  )
  assert.throws(
    () => normalizeRequestPath('/form-activity/submission/preview?id=bad form'),
    /不能包含空格或换行/,
  )
})

test('normalizes semantic and legacy contact-name assertions and rejects contradictory values', () => {
  const expected = {
    title: '动态表单标题',
    primaryContactName: '自动化测试用户3858',
    groupContactName: '题组联系人3859',
  }
  const semantic = parseSubmissionAssertions(JSON.stringify({
    ...expected,
    fields: {
      '姓名[1]': expected.primaryContactName,
      '姓名[2]': expected.groupContactName,
    },
  }))
  assert.equal(semantic.title, expected.title)
  assert.equal(semantic.primaryContactName, expected.primaryContactName)
  assert.equal(semantic.groupContactName, expected.groupContactName)
  assert.deepEqual(semantic.fields, {
    '姓名[1]': expected.primaryContactName,
    '姓名[2]': expected.groupContactName,
  })
  assert.equal(semantic.configuredAssertionCount, 3)

  const legacy = parseSubmissionAssertions(JSON.stringify({
    title: expected.title,
    fields: {
      '姓名[1]': expected.primaryContactName,
      '姓名[2]': expected.groupContactName,
    },
  }))
  assert.equal(legacy.primaryContactName, expected.primaryContactName)
  assert.equal(legacy.groupContactName, expected.groupContactName)

  assert.throws(
    () => parseSubmissionAssertions(JSON.stringify({
      primaryContactName: '语义姓名',
      fields: { '姓名[1]': '冲突姓名', '姓名[2]': expected.groupContactName },
    })),
    /冲突|不一致/,
  )
  assert.throws(() => parseSubmissionAssertions('{invalid-json'), /JSON|解析/)
})

test('builds a non-prefix/non-suffix probe for contains-style fuzzy-search verification', () => {
  for (const value of ['自动化测试用户3858', 'autotest_1788940800000@example.com', '0755-12345678']) {
    const probe = createFuzzyProbe(value)
    assert.ok(probe.length >= 2)
    assert.ok(probe.length < value.length)
    assert.ok(value.includes(probe))
    assert.ok(value.indexOf(probe) > 0, `${probe} 不应只是前缀探针`)
    assert.ok(value.indexOf(probe) + probe.length < value.length, `${probe} 不应只是后缀探针`)
  }
})

test('matches only exact same-origin submission and contact list GET responses', () => {
  const context = {
    origin: 'https://example.test',
    formId: 'dynamic-form',
    apiPathPrefix: '/api',
  }
  assert.equal(isSubmissionListResponse(fakeResponse({
    url: 'https://example.test/api/be/form/dynamic-form/submission?page=1',
  }), context), true)
  assert.equal(isContactListResponse(fakeResponse({
    url: 'https://example.test/api/be/form/dynamic-form/contact?page=1',
  }), context), true)
  for (const candidate of [
    fakeResponse({ method: 'POST', url: 'https://example.test/api/be/form/dynamic-form/submission' }),
    fakeResponse({ url: 'https://other.example.test/api/be/form/dynamic-form/submission' }),
    fakeResponse({ url: 'https://example.test/api/be/form/another-form/submission' }),
    fakeResponse({ url: 'https://example.test/api/be/form/dynamic-form/submission/unexpected' }),
    fakeResponse({ url: 'https://example.test/be/form/dynamic-form/submission' }),
  ]) {
    assert.equal(isSubmissionListResponse(candidate, context), false)
  }
  assert.equal(isContactListResponse(fakeResponse({
    url: 'https://example.test/api/be/form/dynamic-form/submission',
  }), context), false)
})

test('recognizes only the exact bodyless single-feedback read mutation', () => {
  const origin = 'https://example.test'
  const pathname = '/gateway/be/form/form-target/submission/submission-target/read'
  const context = { origin, apiPathPrefix: '/gateway', formId: 'form-target', submissionId: 'submission-target' }
  const matches = (url, method = 'PUT', body = null) => isTargetFeedbackReadRequest({
    method: () => method,
    url: () => url,
    postData: () => body,
  }, context)
  assert.equal(matches(origin + pathname), true)
  assert.equal(matches(origin + pathname, 'GET'), false)
  assert.equal(matches(origin + pathname, 'PUT', '{}'), false)
  assert.equal(matches(origin + pathname + '?extra=1'), false)
  assert.equal(matches(origin + pathname.replace('/submission-target/read', '/read/all')), false)
  assert.equal(matches(origin + pathname.replace('submission-target', 'another-id')), false)
  assert.equal(matches(origin + pathname.replace('form-target', 'another-id')), false)
  assert.equal(matches('https://another.test' + pathname), false)
})

test('parses a successful list payload and associates names only after locating the exact submission id', async () => {
  const fixture = createSubmissionListFixture()
  const outcome = await inspectListResponse(fakeResponse({
    url: `https://example.test/api/be/form/${fixture.formId}/submission`,
    body: fixture.submissionResponse,
  }), {
    submissionId: fixture.submissionId,
    expectedNames: [fixture.primaryContactName, fixture.groupContactName],
    label: 'fixture 提报列表接口',
  })

  assert.equal(outcome.succeeded, true)
  assert.equal(outcome.records.length, 1)
  assert.equal(outcome.targetIndex, 0)
  assert.equal(outcome.targetRecord.id, fixture.submissionId)
})

test('checks all submission/contact filters with contains probes, exact ids, Token, and no writes', async (t) => {
  const {
    result,
    fixture,
    token,
    observedRequests,
  } = await createFixtureRun(t)

  assert.equal(
    result.ok,
    true,
    [
      result.error,
      ...failureAssertions(result).map(({ module, name, error }) => (
        `[${module}] ${name}: ${error ?? '无错误详情'}`
      )),
    ].filter(Boolean).join('\n'),
  )
  assert.equal(result.status, 'passed')
  assert.equal(result.result.status, 'checked')
  assert.equal(result.result.formId, fixture.formId)
  assert.equal(result.result.submissionId, fixture.submissionId)
  assert.equal(result.result.title, fixture.title)
  assert.equal(result.result.primaryContactName, fixture.primaryContactName)
  assert.equal(result.result.groupContactName, fixture.groupContactName)
  assert.equal(result.result.basicFieldCount, BASIC_SUBMISSION_FIELDS.length - 1)
  assert.equal(result.result.searchFieldCount, SUBMISSION_SEARCH_FIELDS.length)
  assert.equal(result.result.submissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
  assert.equal(result.result.contactSearchCount, 3)
  assert.equal(result.assertions.some(({ status }) => status === 'failed'), false)

  const apiRequests = observedRequests.filter(({ path }) => path.startsWith('/api/'))
  assert.ok(apiRequests.length > SUBMISSION_SEARCH_FIELDS.length)
  assert.ok(apiRequests.every(({ authorization }) => authorization === token))
  assert.ok(apiRequests.every(({ method }) => method === 'GET'), '列表检查脚本不得触发任何后台写请求')
  assert.equal(result.result.authenticatedRequestCount, result.result.businessRequestCount)

  const submissionSearches = observedRequests
    .filter(({ method, path }) => method === 'GET'
      && requestUrl({ path }).pathname === `/api/be/form/${fixture.formId}/submission`
      && filterKeys(requestUrl({ path })).length > 0)
    .map((entry) => requestUrl(entry))
  assert.equal(submissionSearches.length, SUBMISSION_SEARCH_FIELDS.length)
  for (const field of SUBMISSION_SEARCH_FIELDS) {
    const matches = submissionSearches.filter((url) => filterKeys(url).includes(field.key))
    assert.equal(matches.length, 1, `${field.label} 应且只应执行一次独立检索`)
    const [url] = matches
    assert.deepEqual(filterKeys(url), [field.key], `${field.label} 查询不得残留其它筛选条件`)
    assert.equal(url.searchParams.get('page'), '1')
    assert.equal(url.searchParams.get('per_page'), '20')
    if (field.kind === 'text') {
      const answer = answerFor(fixture, field.itemKey)
      const probe = url.searchParams.get(field.key)
      assert.equal(probe, createFuzzyProbe(answer), `${field.label} 应使用确定性的中间片段`)
      assert.ok(answer.includes(probe))
      assert.ok(answer.indexOf(probe) > 0)
      assert.ok(answer.indexOf(probe) + probe.length < answer.length)
    } else if (field.kind === 'source') {
      assert.equal(url.searchParams.get(field.key), fixture.sourceText)
    } else if (field.kind === 'revision') {
      assert.equal(url.searchParams.get(field.key), String(fixture.revisionNo))
    } else {
      const values = url.searchParams.get(field.key).split(',')
      assert.equal(values.length, 2)
      assert.ok(values[0].slice(0, 10) <= fixture.createdAt.slice(0, 10))
      assert.ok(values[1].slice(0, 10) >= fixture.createdAt.slice(0, 10))
    }
  }

  const contactSearches = observedRequests
    .filter(({ method, path }) => method === 'GET'
      && requestUrl({ path }).pathname === `/api/be/form/${fixture.formId}/contact`
      && filterKeys(requestUrl({ path })).length > 0)
    .map((entry) => requestUrl(entry))
  assert.equal(contactSearches.length, 3)
  const keywordQueries = contactSearches.filter((url) => url.searchParams.has('filter[keyword]'))
  assert.deepEqual(
    keywordQueries.map((url) => url.searchParams.get('filter[keyword]')).sort(),
    [createFuzzyProbe(fixture.primaryContactName), createFuzzyProbe(fixture.groupContactName)].sort(),
  )
  assert.ok(keywordQueries.every((url) => filterKeys(url).length === 1))
  const contactDateQuery = contactSearches.find((url) => (
    filterKeys(url).includes('filter[created_at_between]')
  ))
  assert.ok(contactDateQuery)
  assert.deepEqual(filterKeys(contactDateQuery), ['filter[created_at_between]'])

  const expectedDetailPath = `/form-activity/submission/preview/reply/${fixture.submissionId}`
  assert.equal(
    observedRequests.filter(({ method, path }) => {
      const url = requestUrl({ path })
      return method === 'GET'
        && url.pathname === expectedDetailPath
        && url.searchParams.get('fid') === fixture.formId
    }).length,
    1,
  )
  assert.ok(observedRequests.some(({ method, path }) => (
    method === 'GET'
      && path === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`
  )))
  assert.doesNotMatch(JSON.stringify(result), /submission-list-success-sensitive-token/)
})

test('checks current feedback record tab with counts, all 24 basic and 20 search fields including channel and remarks', async (t) => {
  const { result, observedRequests, fixture } = await createFixtureRun(t, {
    scenario: 'extended-fields', extendedFields: true, locale: 'zh-CN',
    remarkAddControl: 'button', submissionTab: '反馈记录',
  })
  assert.equal(result.ok, true, JSON.stringify(failureAssertions(result)))
  assert.equal(result.result.basicFieldCount, 23)
  assert.equal(result.result.searchFieldCount, 20)
  assert.equal(result.result.submissionSearchCount, 20)
  assert.equal(result.result.successfulSubmissionSearchCount, 20)
  assert.ok(result.resourceResponses.some((entry) => entry.url.endsWith('/detail-image.png')
    && entry.status === 200 && !entry.incomplete))
  for (const field of fixture.additionalSearchFields) {
    const requests = observedRequests.map(requestUrl).filter((url) => filterKeys(url).includes(field.key))
    assert.ok(requests.length > 0, `${field.key} 必须实际发送检索请求`)
  }
  assert.ok(result.logs.some((log) => log.message.includes('目标记录该字段为空')))
})

for (const [locale, adminLocale, submissionTab, warns] of [
  ['zh-TW', 'zh-HK', '回饋記錄', false],
  ['en', 'en-US', 'Feedback Records', false],
  ['zh-TW', 'zh-HK', 'Responses', true],
  ['zh-TW', 'zh-HK', 'Feedback Records', true],
]) {
  test(`checks ${adminLocale} feedback tab "${submissionTab}" through contact switching and detail verification`, async (t) => {
    const { result, observedRequests, fixture } = await createFixtureRun(t, {
      scenario: `feedback-${locale}`, locale, adminLocale, submissionTab,
    })
    assert.equal(result.ok, true, [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
    assert.equal(result.result.submissionId, fixture.submissionId)
    const warnings = result.logs.filter(log => log.level === 'warning' && log.message.includes('固定文案不符：反馈记录页签'))
    assert.equal(warnings.length, warns ? 1 : 0)
    if (warns) assert.ok(warnings[0].message.includes(`期望「回饋記錄」，实际「${submissionTab}」`))
    assert.equal(result.result.submissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
    assert.equal(result.result.contactSearchCount, 3)
    assert.ok(observedRequests.some(({ path }) => path === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`))
    assert.ok(observedRequests.filter(({ path }) => path.startsWith('/api/')).every(({ method }) => method === 'GET'))
  })
}

test('remark cell text excludes old buttons and current add links while preserving business links', async () => {
  const browser = await launchGoogleChrome()
  try {
    const page = await browser.newPage()
    await page.setContent(`<main><table><thead><tr>
      <th>旧版备注</th><th>新版备注</th><th>空备注</th><th>链接正文</th>
      </tr></thead><tbody><tr>
      <td><span>旧版完整备注</span><button class="submission-remark-add" aria-label="添加备注">添加备注<svg><title>添加图标</title></svg></button></td>
      <td><span>新版完整备注</span><a class="arco-link submission-remark-add">点击添加</a></td>
      <td><a class="arco-link submission-remark-add">点击添加</a></td>
      <td><a class="arco-link" href="/business/document">业务链接文字</a><span>，</span><a href="/business/note">点击添加</a>
        <a class="submission-remark-add">点击添加</a></td>
      </tr></tbody></table></main>`)
    const values = await rowValuesByHeader(page, page.locator('tbody > tr'))
    assert.equal(values.get('旧版备注'), '旧版完整备注')
    assert.equal(values.get('新版备注'), '新版完整备注')
    assert.equal(values.get('空备注'), '')
    assert.equal(values.get('链接正文'), '业务链接文字，点击添加')
    assert.equal(await page.locator('.submission-remark-add').count(), 4, '文本提取不得修改页面 DOM')
  } finally { await browser.close() }
})

test('prepared channel uses exact codes while remarks use fuzzy matches with the current add link, exclusion and cleared-filter recovery', async t => {
  const { result, observedRequests, fixture } = await createFixtureRun(t, {
    scenario: 'prepared-samples', extendedFields: true, preparedSamples: true, locale: 'zh-CN',
    remarkAddControl: 'link',
  })
  assert.equal(result.ok, true, JSON.stringify(failureAssertions(result)))
  assert.equal(result.result.successfulSubmissionSearchCount, 20)
  for (const [key, sample] of [['filter[channel]', 'runChannel4291'], ['filter[remark]', '新增备注完整检索样本']]) {
    const values = observedRequests.map(requestUrl).map(url => url.searchParams.get(key)).filter(Boolean)
    assert.ok(values.includes(sample))
    assert.ok(values.includes(createFuzzyProbe(sample)))
    assert.ok(values.includes(`autotest_absent_${fixture.submissionId}`))
  }
  assert.ok(result.assertions.some(entry => entry.name.includes('不匹配的非空搜索“channel”应排除目标提报') && entry.status === 'passed'))
  assert.ok(result.assertions.some(entry => entry.name.includes('提报筛选“备注信息”接口响应列表应包含目标提报 ID') && entry.status === 'passed'))
  assert.equal(result.logs.some(log => log.message.includes('目标记录该字段为空')), false)
  assert.ok(result.assertions.some(entry => entry.name.includes('清空筛选后应恢复目标行') && entry.status === 'passed'))
})

test('a missing prepared channel fails rather than downgrading to empty-value negative coverage', async t => {
  const { result } = await createFixtureRun(t, {
    scenario: 'lost-prepared-sample', extendedFields: true, preparedSamples: true, missingPreparedSamples: true, locale: 'zh-CN',
  })
  assert.equal(result.ok, false)
  assert.ok(failureAssertions(result).some(item => item.name.includes('响应列表应包含目标提报 ID')))
  assert.equal(result.logs.some(log => log.message.includes('目标记录该字段为空')), false)
  assert.equal(result.result.submissionSearchCount, 20, '渠道正向检索失败后应继续检索其余字段')
})

test('channel dropdown selects its exact title and submits its code, retaining negative API checks and reset recovery', async t => {
  const { result, observedRequests, fixture } = await createFixtureRun(t, {
    scenario: 'channel-dropdown', extendedFields: true, preparedSamples: true, locale: 'zh-CN',
    channelDropdownBehavior: 'normal', detailPresentation: 'drawer',
  })
  assert.equal(result.status, 'passed', [result.error, JSON.stringify(failureAssertions(result))].filter(Boolean).join('\n'))
  assert.equal(result.result.successfulSubmissionSearchCount, 20)
  const values = observedRequests.map(requestUrl).flatMap(url => url.searchParams.getAll('filter[channel]'))
  assert.deepEqual(values, ['runChannel4291', createFuzzyProbe('runChannel4291'), `autotest_absent_${fixture.submissionId}`])
  assert.ok(result.assertions.some(entry => entry.name.includes('渠道选择后请求必须且只能携带目标渠道 code') && entry.status === 'passed'))
  assert.equal(result.assertions.filter(entry => entry.name === '不匹配的渠道 code 应在接口结果中排除目标提报' && entry.status === 'passed').length, 2)
  assert.ok(result.assertions.some(entry => entry.name.includes('channel清空筛选后应恢复目标行') && entry.status === 'passed'))
  assert.ok(result.apiResponses.some(entry => new URL(entry.url).searchParams.get('filter[channel]') === createFuzzyProbe('runChannel4291') && !entry.incomplete))
  assert.equal(result.result.unexpectedMutationCount, 0)
})

test('channel dropdown rejects a matching title mapped to the wrong code and continues later filters', async t => {
  const { result } = await createFixtureRun(t, {
    scenario: 'wrong-channel-code', extendedFields: true, preparedSamples: true, locale: 'zh-CN',
    channelDropdownBehavior: 'wrong-code',
  })
  assert.equal(result.status, 'partial')
  assert.ok(failureAssertions(result).some(entry => entry.name.includes('渠道选择后请求必须且只能携带目标渠道 code')))
  assert.equal(result.result.successfulSubmissionSearchCount, 19)
  assert.ok(result.assertions.some(entry => entry.name.includes('备注信息清空筛选后应恢复目标行') && entry.status === 'passed'))
})

test('derives the form title and both contact names from the exact target detail when assertions are empty', async (t) => {
  const {
    result,
    fixture,
    token,
    observedRequests,
  } = await createFixtureRun(t, {
    scenario: 'empty-assertions',
    assertionMode: 'empty',
  })

  assert.equal(
    result.ok,
    true,
    [
      result.error,
      ...failureAssertions(result).map(({ module, name, error }) => (
        `[${module}] ${name}: ${error ?? '无错误详情'}`
      )),
    ].filter(Boolean).join('\n'),
  )
  assert.equal(result.status, 'passed')
  assert.equal(result.result.status, 'checked')
  assert.equal(result.result.formId, fixture.formId)
  assert.equal(result.result.submissionId, fixture.submissionId)
  assert.equal(result.result.title, fixture.title)
  assert.equal(result.result.primaryContactName, fixture.primaryContactName)
  assert.equal(result.result.groupContactName, fixture.groupContactName)
  assert.equal(result.result.submissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
  assert.equal(result.result.contactSearchCount, 3)
  assert.ok(observedRequests.some(({ method, path, authorization }) => (
    method === 'GET'
      && path === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`
      && authorization === token
  )))
  assert.ok(
    observedRequests
      .filter(({ path }) => path.startsWith('/api/'))
      .every(({ method, authorization }) => method === 'GET' && authorization === token),
  )
})

test('reports a first-party stylesheet failure while still completing the read-only functional flow', async (t) => {
  const { result, observedRequests } = await createFixtureRun(t, { scenario: 'resource-failure' })

  assert.equal(result.ok, false)
  assert.equal(result.status, 'partial')
  assert.equal(result.continuePipeline, true)
  assert.equal(result.result.status, 'checked')
  assert.ok(observedRequests.some(({ path }) => path === '/fixture-assets/missing-submission-list.css'))
  assert.ok(result.resourceResponses.some((entry) => (
    entry.status === 503 && entry.url.endsWith('/fixture-assets/missing-submission-list.css')
  )))
  assert.ok(failureAssertions(result).some(({ module, name }) => (
    module === 'network.resources' || /资源/.test(name)
  )))
})

for (const { scenario, statuses, recovers } of [
  { scenario: 'api-recovery', statuses: [503], recovers: true },
  { scenario: 'api-failure', statuses: [502, 503, 504], recovers: false },
]) {
  test(`retries only the same failing submission search: ${scenario}`, async t => {
    const { result, observedRequests, failedSearchUrl } = await createFixtureRun(t, {
      scenario,
      submissionFailureFilterKey: SEARCHABLE_SUBMISSION_FIELDS[4].filterKey,
      submissionFailureStatuses: statuses,
    })
    assert.ok(failedSearchUrl)
    const attempts = observedRequests.filter(request => request.path === failedSearchUrl)
    assert.equal(attempts.length, recovers ? 2 : 3)
    assert.ok(attempts.every(request => request.method === 'GET'))
    assert.ok(observedRequests.filter(request => request.path.startsWith('/api/'))
      .every(request => request.method === 'GET'))
    const evidence = result.apiResponses.filter(entry => entry.phase === '业务接口重试')
    assert.deepEqual(evidence.map(entry => entry.status), statuses)
    assert.equal(evidence.filter(entry => entry.warning).length, recovers ? 1 : 2)
    const warnings = result.logs.filter(entry => entry.level === 'warning' && entry.message.includes('可能存在网络波动问题'))
    assert.equal(warnings.length, recovers ? 1 : 2)
    if (recovers) {
      assert.equal(result.status, 'passed', result.error)
      assert.equal(result.result.successfulSubmissionSearchCount, SUBMISSION_SEARCH_FIELDS.length)
      assert.equal(result.result.contactSearchCount, 3)
      assert.ok(result.apiResponses.some(entry => entry.status === 200 &&
        new URL(entry.url).pathname + new URL(entry.url).search === failedSearchUrl))
    } else {
      assert.equal(result.status, 'failed', result.error)
      assert.notEqual(result.continuePipeline, true)
      assert.match(result.error, /连续 3 次未返回 HTTP 200/)
      assert.match(result.error, /502、503、504/)
    }
  })
}

test('rejects an HTTP 200 submission search response whose business code is nonzero', async (t) => {
  const failedKey = SEARCHABLE_SUBMISSION_FIELDS[8].filterKey
  const { result, fixture, observedRequests } = await createFixtureRun(t, {
    scenario: 'business-failure',
    submissionBusinessFailureFilterKey: failedKey,
  })

  assert.equal(result.ok, false)
  assert.equal(result.status, 'partial')
  assert.equal(result.continuePipeline, true)
  assert.equal(
    result.result.successfulSubmissionSearchCount,
    SUBMISSION_SEARCH_FIELDS.length - 1,
  )
  const failedRequest = observedRequests.find(({ method, path }) => {
    const url = requestUrl({ path })
    return method === 'GET'
      && url.pathname === `/api/be/form/${fixture.formId}/submission`
      && filterKeys(url).includes(failedKey)
  })
  assert.ok(failedRequest)
  assert.ok(result.apiResponses.some((entry) => (
    entry.status === 200
      && entry.responseBody?.code === 40901
      && entry.url.includes(encodeURIComponent(failedKey).replaceAll('%5B', '[').replaceAll('%5D', ']'))
  )) || result.apiResponses.some((entry) => (
    entry.status === 200 && entry.responseBody?.code === 40901
  )))
  assert.ok(failureAssertions(result).some(({ name, error }) => (
    /业务码|code.*0|business/i.test(`${name} ${error ?? ''}`)
  )))
  assert.equal(
    result.apiResponses.some((entry) => entry.status >= 400),
    false,
    '本用例只能由业务码失败，不能借助 HTTP 失败通过',
  )
})

test('captures a scoped PNG when the list document transport fails before any business request', async (t) => {
  const { result, observedRequests } = await createFixtureRun(t, {
    scenario: 'navigation-failure',
  })

  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /ERR_EMPTY_RESPONSE|page\.goto|Navigation|navigation/i)
  assert.equal(observedRequests.some(({ path }) => path.startsWith('/api/')), false)
  assert.equal(observedRequests.some(({ method }) => method !== 'GET'), false)
  const screenshots = result.artifacts.filter(({ type }) => type === 'screenshot')
  assert.equal(screenshots.length, 1)
  assert.equal(screenshots[0].stepId, SCRIPT_ID)
  assert.match(screenshots[0].relativePath, /^screenshots\/.*\.png$/)
  assert.equal((await stat(screenshots[0].absolutePath)).size > 0, true)
  assert.deepEqual(
    [...(await readFile(screenshots[0].absolutePath)).subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  )
})

test('detects an unexpected same-origin PATCH instead of accepting a read-only pass', async (t) => {
  const { result, fixture, observedRequests } = await createFixtureRun(t, {
    scenario: 'write-request',
  })

  assert.equal(result.ok, false)
  assert.notEqual(result.status, 'passed')
  assert.equal(
    observedRequests.filter(({ method, path }) => (
      method === 'PATCH'
        && path === `/api/be/form/${fixture.formId}/submission/${fixture.submissionId}`
    )).length,
    1,
  )
  assert.ok(failureAssertions(result).some(({ name, error }) => (
    /只读|写请求|POST|PUT|PATCH|DELETE|mutation/i.test(`${name} ${error ?? ''}`)
  )))
})

test('提报排序按历史发布配置包含特殊编号和总分，不依赖当前答卷是否有得分', () => {
  const base = ['created_at', 'updated_at', 'revision_no', 'source']
  for (const showSpecialCode of [false, true]) {
    for (const showTotalScore of [false, true]) {
      const { data } = createSubmissionListFixture({ showSpecialCode, showTotalScore }).submissionResponse
      const expected = [...base]
      if (showSpecialCode) expected.push('special_code')
      if (showTotalScore) expected.push('total_score')
      assert.deepEqual(submissionSortFields(data).sort(), expected.sort())
    }
  }
})

test('提报排序区分未开通排序和接口字段异常', () => {
  const disabled = createSubmissionListFixture({ sortingEnabled: false, showTotalScore: true })
  assert.deepEqual(submissionSortFields(disabled.submissionResponse.data, true), [])
  const { data } = createSubmissionListFixture().submissionResponse
  assert.throws(() => submissionSortFields(data, true), /有计分预期/)
  assert.throws(() => submissionSortFields({ ...data, show_special_code: true }), /special_code/)
  assert.throws(() => submissionSortFields({ ...data, sort_fields: [...data.sort_fields, 'total_score'] }), /total_score/)
  assert.throws(() => submissionSortFields({ ...data, sort_fields: undefined }), /排序字段数组/)
  assert.throws(() => submissionSortFields({ ...data, sort_fields: ['created_at'] }), /updated_at/)
})

test('旧版提报接口保留原有排序检查并尊重已有排序权限', () => {
  assert.deepEqual(submissionSortFields({}), ['created_at', 'updated_at', 'revision_no', 'special_code', 'source'])
  assert.ok(submissionSortFields({}, true).includes('total_score'))
  const legacy = { sort_fields: ['created_at', 'updated_at', 'revision_no', 'source', 'total_score'] }
  assert.ok(!submissionSortFields(legacy).includes('total_score'))
  assert.ok(submissionSortFields(legacy, true).includes('total_score'))
})
