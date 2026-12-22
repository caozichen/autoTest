import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { waitForPageResponsesBeforeNavigation } from './page-response-completion.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

const confirmLabel = /^(确认付款|確認付款|Confirm Payment)$/i
const cashLabel = /^(现金支付|現金付款|Cash Payment)$/i

async function openOrder({ page, siteBaseUrl, apiBaseUrl, activity, enrollment, check, observer, logger, signal }, amount) {
  const { orderNo, submissionId } = enrollment
  const url = new URL('/payment/business-orders', siteBaseUrl)
  url.searchParams.set('filter[order_no]', orderNo)
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const target = new URL(response.url())
      return target.origin === new URL(apiBaseUrl).origin && target.pathname.endsWith('/be/payment/business-orders')
        && target.searchParams.get('filter[order_no]') === orderNo
    }),
    page.goto(url.href, { waitUntil: 'domcontentloaded' }),
  ])
  const body = await response.json()
  check(body.code, 0, '按本次业务订单号查询成功')
  check(body.data.list.length, 1, '本次现场付款应仅有一笔子订单')
  const order = body.data.list[0]
  check(order.order_no, orderNo, '收款前核对主订单号')
  check(order.form_id, activity.formId, '收款前核对表单 ID')
  check(order.submission_id, submissionId, '收款前核对答卷 ID')
  check(order.payment_method, 'onsite', '仅处理现场付款订单')
  check(Number(order.actual_amount), amount, '订单列表金额匹配票档合计')
  const row = page.locator('.arco-table-tr:visible').filter({ has: page.getByText(order.sub_order_no, { exact: true }) })
  await flowExpect(row, '列表应定位唯一目标订单').toHaveCount(1)
  for (const value of [orderNo, order.actual_amount_text, order.status_text, order.payment_method_text, activity.title]) {
    await expect(row, `业务订单展示 ${value}`).toContainText(value)
  }
  await waitForPageResponsesBeforeNavigation(page, observer, { origins: [url.origin], logger, signal })
  return { order, confirm: row.getByRole('button', { name: confirmLabel }) }
}

async function confirmCash({ page, apiBaseUrl, enrollment, check }, button) {
  await clickWhenReady(button)
  const dialog = page.locator('.confirm-payment-modal:visible')
  const cash = dialog.locator('.confirm-payment-modal__method-card').filter({ has: page.locator('strong').filter({ hasText: cashLabel }) })
  await clickWhenReady(cash)
  await flowExpect(cash, '必须明确选择现场现金收款').toHaveClass(/method-card--active/)
  const endpoint = `${apiBaseUrl.replace(/\/$/, '')}/be/payment/business-orders/${enrollment.orderNo}/confirm-paid`
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST'),
    clickWhenReady(dialog.locator('.confirm-payment-modal__submit')),
  ])
  check(response.request().postDataJSON().payment_onsite_method, 'cash', '后台确认收款方式')
  const body = await response.json()
  check(body.code, 0, '确认付款业务码')
  check(body.data?.success, true, '现场收款成功')
  await expect(dialog, '确认完成后关闭付款弹窗').toBeHidden()
}

export async function verifyOnsitePayment(context) {
  const { activity, enrollment, read, request, answer, check, logger } = context
  const { orderNo, submissionId } = enrollment
  const path = `/submission/${submissionId}/payment-detail`
  const payment = await read(path)
  check(payment.source.form_id, activity.formId, '付款详情所属表单')
  check(payment.source.activity_id, activity.activityId, '付款详情所属活动')
  check(payment.order.order_no, orderNo, '付款详情订单应来自前序报名')
  const tickets = answer.items.find(item => item.item_key === activity.payment.itemKey)?.value?.[0]?.answer
  check(tickets?.length, 1, '现场付款仅购买本次票档')
  const tier = activity.payment.tiers.find(tier => tier.value === tickets[0].value)
  flowExpect(tier, '票档必须属于已发布活动').toBeTruthy()
  const quantity = enrollment.remainingBefore - enrollment.remainingAfter
  const amount = tier.price * quantity
  check(Number(tickets[0].quantity), quantity, '报名人数匹配购票数')
  check(Number(tickets[0].price), tier.price, '报名票价')
  check(payment.amount_summary.currency, 'HKD', '核对订单币种')
  check(payment.items.map(({ label, quantity }) => ({ label, quantity })), [{ label: tier.label, quantity }], '核对订单票档和数量')
  const { order, confirm } = await openOrder(context, amount)
  check(order.status, payment.order.order_status, '订单列表与付款详情状态')
  if (order.status === 'pending') {
    check(order.actions.can_confirm_paid, true, '待付款订单允许确认收款')
    check(context.rows.length, 0, '待付款答卷暂不生成正式报名')
    await confirmCash(context, confirm)
    await waitForPageResponsesBeforeNavigation(context.page, context.observer, { origins: [new URL(context.siteBaseUrl).origin], logger, signal: context.signal })
  } else {
    check(order.status, 'paid', '重试只允许继续核验已收款订单')
    logger('info', '订单已收款，继续检查订单及报名记录')
  }
  await flowExpect.poll(async () => (await read(path)).order.order_status, {
    message: '现场订单应完成收款', timeout: scaleTimeout(30000),
  }).toBe('paid')
  const paid = await openOrder(context, amount)
  check(paid.order.status, 'paid', '刷新后订单已收款')
  check(paid.order.payment_onsite_method, 'cash', '订单应记录现金收款')
  check(paid.order.actions.can_confirm_paid, false, '已收款订单不可再次确认')
  await expect(paid.confirm, '已收款订单隐藏重复确认入口').toHaveCount(0)
  const detail = await request(`/payment/business-orders/${encodeURIComponent(order.sub_order_no)}`)
  check(detail.main_info.order_no, orderNo, '子订单详情应对应本次主订单')
  check(detail.main_info.status, 'paid', '子订单状态')
  expect(detail.main_info.paid_at, '收款时间').toBeTruthy()
  expect(detail.main_info.operation_user_id, '收款操作人').toBeTruthy()
  check(detail.source_info.submission_id, submissionId, '子订单对应答卷')
  check(detail.amount_info.currency, 'HKD', '收款币种')
  check(Number(detail.amount_info.actual_amount), amount, '实际收款金额')
  check(detail.payment_info.payment_onsite_method, 'cash', '子订单确认方式')
  if (order.status === 'pending') {
    const retry = await request(`/payment/business-orders/${orderNo}/confirm-paid`, { payment_onsite_method: 'cash' }, 40004)
    expect(retry?.success, '重复收款不得返回成功').not.toBe(true)
  }
  const verified = await read(path)
  check(verified.order.order_status, 'paid', '重复收款拦截后付款状态')
  check(verified.amount_summary, payment.amount_summary, '收款及重复操作不得改变订单金额')
  check(verified.items, payment.items, '收款前后票档和数量一致')
  return { orderNo, amount, currency: 'HKD', status: 'paid', method: 'cash' }
}
