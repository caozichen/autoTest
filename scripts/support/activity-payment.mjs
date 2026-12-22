import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { openFormSettingsMenu } from './form-navigation.mjs'
import { expect } from './recorded-expect.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

const TICKET_NAMES = {
  'zh-HK': ['普通票', '優惠票', '免費票', '限量票'],
  'zh-CN': ['普通票', '优惠票', '免费票', '限量票'],
  'en-US': ['Standard', 'Discount', 'Free', 'Limited'],
}
const CONFIRM = /^(确定|确认|確定|確認|保存|儲存|Save|Confirm|OK)$/i

export async function addPaymentTiers(page, locale) {
  const [standard, discount, free, limited] = TICKET_NAMES[locale]
  const tiers = [
    { label: standard, price: 100, quantity: 5 },
    { label: discount, price: 50, quantity: 2 },
    { label: free, price: 0, quantity: 2 },
    { label: limited, price: 200, quantity: 1 },
  ]
  const palette = page.locator('button[data-component-type="payment"]')
  await flowExpect(palette, '机构须开放付款档位').toBeEnabled()
  await clickWhenReady(palette)
  const card = page.locator('.form-field[data-component-type="payment"][data-container-path=""]')
  const handles = card.locator('.payment-tier-handle')
  await flowExpect(handles, '付款题默认应有一个档位').toHaveCount(1)
  for (const [index, tier] of tiers.entries()) {
    if (index) await clickWhenReady(card.getByRole('button', { name: /添加档位|新增檔位|Add tier/i }))
    const name = handles.nth(index).locator('..').locator('[contenteditable="true"]')
    await name.fill(tier.label)
    await name.blur()
    const amount = card.locator('input[inputmode="decimal"]').nth(index)
    await amount.fill(String(tier.price))
    await amount.blur()
    await expect(name, `付款档位 ${index + 1} 名称`).toHaveText(tier.label)
    await expect(amount, `${tier.label} 票价`).toHaveValue(new RegExp(`^${tier.price}(?:\\.00)?$`))
  }
  await clickWhenReady(card.getByRole('button', { name: /档位数量设定|檔位數量設定|Tier quantity settings/i }))
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('switch') })
  const enabled = dialog.getByRole('switch')
  if (!await enabled.isChecked()) await clickWhenReady(enabled)
  const inputs = dialog.locator('input[inputmode="numeric"]')
  await flowExpect(inputs, '各档位应提供库存及购买上限').toHaveCount(tiers.length * 2)
  for (const [index, tier] of tiers.entries()) {
    await inputs.nth(index * 2).fill(String(tier.quantity))
    await inputs.nth(index * 2 + 1).fill(String(tier.quantity))
  }
  await clickWhenReady(dialog.getByRole('button', { name: CONFIRM }))
  await flowExpect(dialog, '档位库存保存后应关闭设置').toBeHidden({ timeout: scaleTimeout(45_000) })
  return tiers
}

export function checkTiers(item, tiers, check) {
  const products = item?.option?.products
  check(products?.length, tiers.length, '付款档位总数')
  check(Number(item?.common_config?.product_quantity?.enabled), 1, '档位库存开启')
  for (const [index, tier] of tiers.entries()) {
    const product = products?.[index]
    check(product?.label, tier.label, `付款档位 ${index + 1} 名称`)
    check(Number(product?.price ?? NaN), tier.price, `${tier.label} 票价`)
    check(Number(product?.quantity), tier.quantity, `${tier.label} 库存`)
    check(Number(product?.purchase_limit), tier.quantity, `${tier.label} 购买上限`)
    check(Boolean(product?.value), true, `${tier.label} 档位标识`)
    if (tier.value) check(product?.value, tier.value, `${tier.label} 档位标识持久化`)
  }
  check(new Set(products?.map(product => product.value)).size, tiers.length, '付款档位标识唯一')
}

export function checkPaymentStocks(form, tiers, check) {
  // 实际扣减依据表单级库存配置，按档位标识核对，避免顺序变化影响判断。
  const quantities = form.payment_config?.product_quantity
  check(Number(quantities?.enabled), 1, '付款档位库存限制开启')
  check(quantities?.stocks?.length, tiers.length, '付款档位库存记录数量')
  for (const tier of tiers) {
    const stock = quantities?.stocks?.find(item => item.value === tier.value)
    check(Number(stock?.quantity), tier.quantity, `${tier.label} 对应库存配置`)
    check(Number(stock?.purchase_limit), tier.quantity, `${tier.label} 对应购买上限配置`)
  }
}

export function checkPaymentMethod(form, mode, check) {
  const method = form.payment_config?.payment_method
  check(Number(method?.enabled), 1, '启用付款')
  check(method?.payment_mode?.selected?.map(item => item.mode), [mode], '仅启用现场付款')
  // 回读时可能保留渠道分组，只有 children 中的商户渠道 ID 能用于线上下单。
  const channels = method?.payment_channel?.selected
  check(Array.isArray(channels) && channels.every(channel => Array.isArray(channel.children) && !channel.children.length),
    true, '现场付款不绑定线上商户渠道')
}

export async function configureOnsitePayment(page, formId, logger, read) {
  const enabled = page.getByRole('switch', { name: /支付设置开关|付款設定開關|Payment settings switch/i })
  await openFormSettingsMenu(page, 'payment', { formId, logger, ready: enabled, label: '进入活动付款设置' })
  if (!await enabled.isChecked()) await clickWhenReady(enabled)
  const edit = page.getByRole('button', { name: /编辑付款方式设定|編輯付款方式設定|Edit payment method settings/i })
  const section = enabled.locator('xpath=ancestor::section[1]')
  const methods = section.locator('button:has(> [role="checkbox"])')
  // 新档位首次开启付款时直接进入编辑，已有配置则需要点击编辑。
  await flowExpect(edit.or(methods.first()).first(), '等待付款方式加载').toBeVisible()
  if (await edit.isVisible()) await clickWhenReady(edit)
  const onsiteLabel = /[现現][场場金](支付|付款)|on[ -]?site|cash/i
  const onsite = methods.filter({ hasText: onsiteLabel })
  await flowExpect(onsite, '应提供现场付款方式').toHaveCount(1)
  const choice = onsite.getByRole('checkbox')
  if (!await choice.isChecked()) await clickWhenReady(choice)
  const alternatives = onsite.locator('..').locator(':scope > button').filter({ hasNotText: onsiteLabel })
  for (const method of await alternatives.all()) {
    const checkbox = method.getByRole('checkbox')
    if (await checkbox.isChecked()) {
      await clickWhenReady(checkbox)
    }
  }
  await expect(choice, '应勾选现场付款').toBeChecked()
  await clickWhenReady(section.getByRole('button', { name: CONFIRM }))
  await flowExpect(edit, '保存现场付款方式后回到查看状态').toBeVisible({ timeout: scaleTimeout(45_000) })
  const { form } = await read('', true)
  // TEST 部分机构单列现金与 POS，另一些机构以 onsite 表示现场支付。
  const mode = form.payment_config?.payment_method?.payment_mode?.selected?.[0]?.mode
  flowExpect(['onsite', 'cash'], '仅允许现场支付或现场现金').toContain(mode)
  checkPaymentMethod(form, mode, (actual, expected, label) => flowExpect(actual, label).toEqual(expected))
  return mode
}
