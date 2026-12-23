import { randomUUID } from 'node:crypto'
import { publicOriginForSite } from '../../shared/form-environment.mjs'
import { check } from './activity-admin.mjs'
import { navigateAdmin, uiWrite } from './activity-operations.mjs'
import { expect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'
import { decodeQrImage } from './form-public-enhancements.mjs'
import { attachNetworkObserver } from './api-response-recorder.mjs'
import { waitForPageResponsesBeforeNavigation } from './page-response-completion.mjs'

const route = sid => '/form-activity/submission/preview/session-attendance/' + sid

async function sign(page, canvas) {
  await expect(canvas).toBeVisible()
  await canvas.scrollIntoViewIfNeeded()
  const box = await canvas.boundingBox()
  const move = (x, y) => page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 9 })
  await move(.15, .6)
  await page.mouse.down()
  for (const point of [[.35,.2],[.28,.76],[.6,.36],[.52,.68],[.8,.5]]) await move(...point)
  await page.mouse.up()
}

async function mobile(ctx, admin, work) {
  const { activity, options, browser, siteBaseUrl, signal, logger } = ctx
  const context = await browser.newContext({ locale: activity.adminLocale, timezoneId: 'Asia/Hong_Kong',
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: options.ignoreHTTPSErrors,
    userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' })
  const observer = attachNetworkObserver(context, { initialPhase: admin ? '管理员扫码' : '参与者自助签到',
    onApiResponse: options.recordApiResponse, onResourceResponse: options.recordResourceResponse })
  try {
    await observer.ready
    if (admin) await context.addInitScript(({ origin, token, locale }) => {
      if (location.origin !== origin) return
      localStorage.setItem('token', token)
      localStorage.setItem('arco-locale', locale)
    }, { origin: new URL(siteBaseUrl).origin, token: options.extraHTTPHeaders.Authorization, locale: activity.adminLocale })
    const page = await context.newPage()
    page.setDefaultTimeout(scaleTimeout(30000))
    await work(page)
    await waitForPageResponsesBeforeNavigation(page, observer, { origins: [new URL(page.url()).origin], signal, logger })
  } finally {
    try { await observer.stop({ signal }) } finally { await context.close() }
  }
}

export async function attendancePage(ctx, session) {
  const { activity, page, siteBaseUrl } = ctx
  await navigateAdmin(ctx, route(session.id) + '?form_id=' + activity.formId)
  const root = page.locator('.session-attendance-detail-page')
  const stats = root.locator('.detail-stats__value')
  const expected = [session.expected_count, session.attended_count, session.expected_count - session.attended_count,
    Number(session.attendance_rate), session.total_recognized_minutes]
  await expect(stats).toHaveCount(expected.length)
  for (const [index, n] of expected.entries()) {
    await expect.poll(async () => parseFloat(await stats.nth(index).innerText()), { message: '页面出席统计 ' + (index + 1) }).toBe(n)
  }
  const url = await decodeQrImage(root.locator('img.qr-box__img--image'))
  check(url.origin, publicOriginForSite(siteBaseUrl), '签到二维码公开域名')
  check(url.pathname.endsWith('/client/signin.html'), true, '签到公开入口')
  check(url.searchParams.get('form_id'), activity.formId, '签到二维码表单')
  check(url.searchParams.get('activity_session_id'), session.id, '签到二维码场次')
  return url
}

function verifyPayload({ activity, person }, { data, payload }) {
  check(payload.activity_enrollment_id, person.id, '签到请求关联报名者')
  check(payload.action, 'signin', '签到请求动作')
  check(Boolean(payload.operation_id), true, '签到携带幂等标识')
  check(Boolean(payload.upload_id), activity.requireSignature, '手写签名按开关上传')
  check(data.is_signed, true, '签到操作成功')
}

export async function manualSignin(ctx) {
  const { page, activity, person, path } = ctx
  const manual = /^(手动签到|手動簽到|Manual check-in)$/i
  const row = page.locator('tr.arco-table-tr').filter({ has: page.getByText(person.name, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: manual }) })
  await expect(row, '唯一匹配报名者姓名').toHaveCount(1)
  await clickWhenReady(row.getByRole('button', { name: manual }))
  const modal = page.locator('.arco-modal:visible').filter({ has: page.locator('.manual-signin-remark') })
  await modal.locator('textarea').fill('自动化手动签到')
  const canvas = modal.locator('.signin-confirm-modal__signature-canvas')
  if (activity.requireSignature) await sign(page, canvas)
  else await expect(canvas).toHaveCount(0)
  const result = await uiWrite(page, 'POST', path, () => clickWhenReady(modal.locator('.arco-modal-footer .arco-btn-primary')))
  verifyPayload(ctx, result)
  await expect(modal).toBeHidden()
  return result
}

export async function scanSignin(ctx) {
  const { activity, siteBaseUrl, person, sid, path } = ctx
  await mobile(ctx, true, async page => {
    const target = new URL(route(sid) + '/admin-scan', siteBaseUrl)
    target.searchParams.set('form_id', activity.formId)
    target.searchParams.set('form_submission_id', person.form_submission_id)
    const lookup = await uiWrite(page, 'POST', '/form/activity/signin', () => page.goto(target.href, { waitUntil: 'domcontentloaded' }))
    check(lookup.data.activity.activity_id, activity.activityId, '扫码活动')
    check(lookup.data.enrollment.activity_enrollment_id, person.id, '扫码匹配唯一报名')
    check(lookup.data.sessions.some(s => s.activity_session_id === sid && s.can_signin), true, '扫码场次允许签到')
    const result = await uiWrite(page, 'POST', path, async () => {
      await page.locator('.scan-result-footer .confirm-button').click()
      if (activity.requireSignature) {
        const modal = page.locator('.arco-modal:visible')
        await sign(page, modal.locator('.signin-confirm-modal__signature-canvas'))
        await modal.locator('.arco-modal-footer .arco-btn-primary').click()
      }
    })
    verifyPayload(ctx, result)
    check(result.payload.form_submission_id, person.form_submission_id, '管理员扫码答卷')
  })
}

export function signinContact(row) {
  const match = /^(\+852|\+86)-(\d+)$/.exec(String(row.mobile).replace(/\s/g, ''))
  if (!match || (match[1] === '+852' ? 8 : 11) !== match[2].length) throw new Error('缺少有效的报名手机区号和号码')
  return { area: match[1], number: match[2], email: String(row.email || '').trim().toLowerCase() }
}

export function requireSigninContact(row) {
  const contact = signinContact(row)
  check(contact.email.includes('@') && !contact.email.includes('*'), true, '参与者有可验证的邮箱')
  return contact
}

export async function selfSignin(ctx, url, row, sharedEmail) {
  const { activity, sid } = ctx
  const { area, number, email } = requireSigninContact(row)
  await mobile(ctx, false, async page => {
    const path = '/f/activity/' + activity.formId + '/session/' + sid + '/signin'
    const wait = method => page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname.endsWith(path))
    const [info] = await Promise.all([wait('GET'), page.goto(url.href, { waitUntil: 'domcontentloaded' })])
    const details = await info.json()
    check(Number(details.code), 0, '公开签到详情可用')
    check(details.data.activity_title, activity.title, '扫码公开活动标题')
    check(details.data.can_signin, true, '自助签到窗口开放')
    check(details.data.allows_signout, activity.durationMode === 'checkinout', '公开签退能力匹配计时方式')
    check(Number(details.data.require_signature), activity.requireSignature ? 1 : 2, '公开签到签名要求')
    check([...details.data.identity_fields].sort(), ['email', 'mobile'], '公开核验字段')
    const missing = await page.request.post(info.url(), { data: { action: 'lookup', email: randomUUID() + '@example.com' } })
    check(Number((await missing.json()).code), 40001, '未报名邮箱无法签到')
    const byEmail = await page.request.post(info.url(), { data: { action: 'lookup', email } })
    check(Number((await byEmail.json()).code), sharedEmail ? 30002 : 0, '多人共用邮箱时须补充手机号')
    await page.locator('#mobileAreaCode').selectOption(area)
    await page.locator('#mobileInput').fill(number)
    await page.locator('#emailInput').fill(email)
    const submit = async action => {
      const [response] = await Promise.all([wait('POST'), (async () => {
        await page.locator('#signinBtn').click()
        if (action === 'signout') await page.locator('#checkoutConfirm').click()
      })()])
      const payload = response.request().postDataJSON()
      const body = await response.json()
      check(payload.action, action, '自助签到动作')
      check(payload.email === email && payload.mobile === area + '-' + number, true, '本人邮箱与手机号匹配')
      check(Number(body.code), 0, '自助签到业务成功')
      return { payload, data: body.data }
    }
    const lookup = await submit('lookup')
    check(lookup.data.can_signin, true, '取消签到后允许本人重新签到')
    if (activity.requireSignature) await sign(page, page.locator('#signatureCanvas'))
    const signed = await submit('signin')
    check(Boolean(signed.payload.upload_id), activity.requireSignature, '自助签名上传符合要求')
    check(signed.data.is_signed, true, '公开页签到结果')
    await expect(page.locator('#attendanceRecord')).toBeVisible()
    if (activity.durationMode === 'checkinout') {
      check(signed.data.attendance_state, 'unsigned', '本人签到后待签退')
      await page.locator('#signinBtn').click()
      await page.locator('#checkoutCancel').click()
      await expect(page.locator('#checkoutDialog')).toBeHidden()
      const out = await submit('signout')
      check(out.data.attendance_state, 'signed_out', '公开端签退成功')
      check(Boolean(out.payload.upload_id), false, '签退无需重复上传签名')
      const replay = await page.request.post(info.url(), { data: out.payload })
      const result = await replay.json()
      check(Number(result.code), 0, '重复签退幂等')
      check(result.data.signout_time, out.data.signout_time, '重复签退保留首次签退时间')
    }
  })
}
