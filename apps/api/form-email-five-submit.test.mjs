import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import {
  TEST_EMAILS,
  FORM_SUBTITLE,
  assertContactItems,
  assertContactSubmissionPayload,
  assertMailHeaderImageLoaded,
  emailTestContent,
  recordMailAdminApiResponse,
} from '../../scripts/form-email-five-submit.ui.spec.mjs'
import { createFormSettingsContent } from '../../scripts/support/form-settings-content.mjs'
import { assertSubmissionPeriod, createPeriodRegression, resolveSubmissionPeriod } from '../../scripts/support/form-submission-period.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'
import { resolveScriptEntryUrl, validateScriptConfig } from './script-config-repository.mjs'
import { ONE_PIXEL_PNG } from './support/form-all-fields-submit-full-run-fixture.mjs'

const fieldKeys = { username: 'username_1', mobile: 'mobile_1', email: 'email_1' }
const contactItems = Object.entries(fieldKeys).map(([type_code, item_key]) => ({
  type_code, item_key, hidden: 2, rule_config: { required: { enabled: 1 } },
  ...(type_code === 'username' ? { common_config: { name_title: { enabled: 1 } } } : {}),
}))

test('registers ordinary and mainland mail flows with the existing timeout and five recipients', async () => {
  assert.deepEqual(TEST_EMAILS, [
    '2637005402@qq.com',
    'cyh_iris_chen@163.com',
    'cici0318532cyh@gmail.com',
    'cyh-chen@outlook.com',
    'caozichen@lingxi360.cn',
  ])
  for (const id of ['form-email-five-submit', 'form-email-five-submit-mainland']) {
    const config = validateScriptConfig(JSON.parse(await readFile(
      new URL(`../../config/scripts/${id}.json`, import.meta.url), 'utf8',
    )))
    assert.equal(config.timeoutMs, 600_000)
    assert.equal(config.enabled, true)
    await import(await resolveScriptEntryUrl(config))
  }
})

test('contact-only form requires the three original contact fields', () => {
  assert.deepEqual(assertContactItems([
    { type_code: 'page', item_key: 'page_1', hidden: 2 },
    ...contactItems,
    { type_code: 'input', item_key: 'duration', hidden: 1 },
  ], '测试').map(item => item.type_code), ['username', 'mobile', 'email'])
  assert.throws(() => assertContactItems(contactItems.slice(0, 2), '测试'))
  assert.throws(() => assertContactItems([
    ...contactItems.slice(0, 2),
    { ...contactItems[2], rule_config: { required: { enabled: 2 } } },
  ], '测试'))
})

test('waits for the configured public header image and records failed decoding without aborting', async t => {
  const browser = await launchGoogleChrome()
  let releaseImage
  const imageGate = new Promise(resolve => { releaseImage = resolve })
  t.after(async () => {
    releaseImage()
    await browser.close()
  })
  const page = await browser.newPage()
  const base = 'http://header-image-fixture.test'
  const slowImage = base + '/slow.png'
  const brokenImage = base + '/broken.png'
  const unrelatedImage = 'data:image/png;base64,' + ONE_PIXEL_PNG.toString('base64')
  await page.route(slowImage, async route => {
    await imageGate
    await route.fulfill({ status: 200, contentType: 'image/png', body: ONE_PIXEL_PNG })
  })
  await page.route(brokenImage, route => route.fulfill({
    status: 200, contentType: 'image/png', body: 'invalid PNG bytes',
  }))
  const assertions = []
  const options = { index: 1, signal: new AbortController().signal, timeoutMs: 1_500 }
  const checkHeader = (url, hidden = 2) => runWithAssertionRecorder(
    'form-email-five-submit', assertion => assertions.push(assertion),
    () => assertMailHeaderImageLoaded(page, {
      theme_config: { header_image: { hidden, image: { url } } },
    }, options),
  )
  const body = url => `<div class="runtime-renderer">
    <div class="form-header-img"><img src="${url}"></div>
    <img src="${unrelatedImage}">
  </div>`

  await page.setContent(body(slowImage), { waitUntil: 'domcontentloaded' })
  const header = page.locator('.form-header-img img')
  assert.equal(await header.evaluate(image => image.complete), false)
  let headerCheckFinished = false
  const pendingCheck = checkHeader(slowImage).then(() => { headerCheckFinished = true })
  await delay(100)
  const finishedBeforeLoad = headerCheckFinished
  releaseImage()
  await pendingCheck
  assert.equal(finishedBeforeLoad, false)
  assert.equal(await header.evaluate(image => image.complete && image.naturalWidth > 0), true)
  assert.ok(assertions.some(assertion => assertion.status === 'passed'))
  assert.ok(assertions.every(assertion => assertion.status === 'passed'))

  assertions.length = 0
  await page.setContent(body(brokenImage))
  assert.equal(await header.evaluate(image => image.complete && image.naturalWidth === 0), true)
  await checkHeader(brokenImage)
  assert.ok(assertions.some(assertion => assertion.status === 'failed'))

  assertions.length = 0
  await page.setContent('<div class="runtime-renderer"></div>')
  await checkHeader(slowImage, 1)
  await checkHeader(undefined)
  assert.deepEqual(assertions, [])
})

test('temporarily records only the four incomplete TEST list reads as warnings', () => {
  const adminOrigin = 'https://lx.admin.lingxi.tech'
  const options = { adminOrigin, environmentCode: 'TEST' }
  const listUrl = adminOrigin + '/form-activity/list'
  const entry = {
    phase: '发布推广设置 timed', method: 'GET', status: 0, ok: false,
    incomplete: true, failureKind: 'timeout', pageUrl: listUrl, frameUrl: listUrl,
    url: adminOrigin + '/api/be/form/list?page=1&per_page=20',
  }
  const forwarded = []
  const record = response => forwarded.push(response)
  for (const path of [
    '/api/be/form/category',
    '/api/be/form/list?page=1&per_page=20',
    '/api/base/display-content?content_keys[]=form_onboarding',
    '/api/be/sys-user/user/all',
  ]) {
    const response = { ...entry, url: adminOrigin + path }
    recordMailAdminApiResponse(response, record, options)
    assert.deepEqual(forwarded.pop(), { ...response, warning: true })
  }

  for (const [changes, runOptions] of [
    [{ status: 503, incomplete: false }, options],
    [{ status: 200, ok: true, incomplete: false }, options],
    [{ failureKind: 'network' }, options],
    [{ method: 'POST' }, options],
    [{ phase: '已发布列表验证' }, options],
    [{ pageUrl: adminOrigin + '/form-activity/settings' }, options],
    [{ url: adminOrigin + '/api/be/form/something-else' }, options],
    [{}, { ...options, environmentCode: 'HK' }],
  ]) {
    const response = { ...entry, ...changes }
    recordMailAdminApiResponse(response, record, runOptions)
    assert.equal(forwarded.pop(), response)
  }
})

test('preserves the existing user email copy and adds the mail test description', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-29T02:00:00Z') })
  const args = { title: '邮件测试表单', formId: 'form-101', siteBaseUrl: 'https://test.admin.lingxi360.com' }
  const original = createFormSettingsContent(args).automationNotification
  const content = emailTestContent(args.title, args.formId, args.siteBaseUrl)
  assert.equal(content.subject, original.subject)
  assert.ok(content.body.startsWith(original.body))
  assert.match(content.body, /邮件测试说明：.*五个指定邮箱/)
  assert.match(FORM_SUBTITLE, /邮件测试/)
})

test('checks each submission by item key and rejects an earlier email', () => {
  const data = {
    formId: 'form-101', revisionNo: 1, name: '邮件测试用户',
    mobile: '13912345678', email: TEST_EMAILS[1],
  }
  const payload = {
    revision_no: data.revisionNo,
    answers: [
      { item_key: fieldKeys.username, answer: { value: data.name } },
      { item_key: fieldKeys.mobile, answer: { area_code: '+86', value: data.mobile } },
      { item_key: fieldKeys.email, answer: data.email },
    ],
  }
  const requestUrl = `https://lx.lingxi.tech/api/f/form/${data.formId}/submission`
  const entries = assertContactSubmissionPayload(payload, fieldKeys, data, '第 2 次', requestUrl)
  assert.equal(entries.size, 3)
  assert.throws(() => assertContactSubmissionPayload(payload, fieldKeys, data, '第 2 次',
    'https://lx.lingxi.tech/api/f/form/other-form/submission'))
  assert.throws(() => assertContactSubmissionPayload({
    ...payload,
    answers: payload.answers.map(entry => entry.item_key === fieldKeys.email
      ? { ...entry, answer: TEST_EMAILS[0] } : entry),
  }, fieldKeys, data, '第 2 次', requestUrl))
})

test('mail submission periods use Shanghai dates across month boundaries and contain the whole run', () => {
  const now = Date.parse('2026-01-31T16:30:00Z')
  const period = resolveSubmissionPeriod({}, now)
  assert.deepEqual(period, { startTime: '2026-01-31 00:00:00', endTime: '2026-02-08 23:59:59', timeRange: 'in_progress' })
  assert.equal(resolveSubmissionPeriod({ SUBMISSION_START_TIME: '2026-01-30 12:00:00',
    SUBMISSION_END_TIME: '2026-02-03 18:00:00' }, now).startTime, '2026-01-30 12:00:00')
  for (const variables of [
    { SUBMISSION_START_TIME: '2026-02-30 12:00:00' },
    { SUBMISSION_START_TIME: '2026-02-02 00:00:00' },
    { SUBMISSION_END_TIME: '2026-02-01 00:30:00' },
    { SUBMISSION_START_TIME: '2026-02-01T00:00:00' },
  ]) assert.throws(() => resolveSubmissionPeriod(variables, now))
})

test('period readback rejects settings or list timestamps that did not persist', () => {
  const period = resolveSubmissionPeriod({}, Date.parse('2026-10-21T02:00:00Z'))
  const form = { start_time: period.startTime, end_time: period.endTime,
    submit_config: { time_range_close_rule: { enabled: '1', start_time: period.startTime, end_time: period.endTime } } }
  assert.doesNotThrow(() => assertSubmissionPeriod(form, period, '测试'))
  assert.throws(() => assertSubmissionPeriod({ ...form, end_time: null }, period, '测试'))
  assert.throws(() => assertSubmissionPeriod({ ...form, submit_config: { time_range_close_rule: { enabled: 2 } } }, period, '测试'))
})

test('time-limit scenarios straddle Shanghai New Year and reject formatting loss or swapped messages', () => {
  const { tips, closed, upcoming } = createPeriodRegression('test123', Date.parse('2026-12-31T16:01:00Z'))
  assert.equal(closed.endTime, '2026-12-30 23:59:59')
  assert.equal(upcoming.startTime, '2027-01-03 00:00:00')
  const rule = { enabled: 1, start_time: closed.startTime, end_time: closed.endTime,
    not_open_message: '<p><strong>填报尚未开始</strong></p><p>开始后再来填写 · test123</p>',
    already_closed_message: '<p><strong>填报已经结束</strong></p><p>感谢关注本次填报 · test123</p>' }
  const check = override => assertSubmissionPeriod({ start_time: rule.start_time, end_time: rule.end_time,
    submit_config: { time_range_close_rule: { ...rule, ...override } } }, { ...closed, tips }, '草稿')
  assert.doesNotThrow(() => check({}))
  assert.throws(() => check({ already_closed_message: tips.already_closed_message.text }))
  assert.throws(() => check({ already_closed_message: rule.not_open_message }))
})
