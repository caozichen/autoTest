import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { expect } from './recorded-expect.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'

const SIGNATORY = /^(显示联署名单|顯示聯署名單|Show signatory list)$/i
const SYSTEM_FEEDBACK = /^(系统反馈提示语|系統回饋提示語|System feedback messages)$/i
const CONFIRM = /^(确认|确定|確認|確定|Confirm)$/i

async function saveByClick({ page, formId, inspectBusinessResponse }, control, label) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.endsWith(`/be/form/${formId}/config`), { timeout: scaleTimeout(45_000) }),
    clickWhenReady(control),
  ])
  flowExpect((await inspectBusinessResponse(response, label)).succeeded, label).toBe(true)
  await waitForUiReady(page)
  return response.request().postDataJSON()
}

export async function configureSystemFeedback(args, finalState) {
  const toggle = args.page.getByRole('switch', { name: SYSTEM_FEEDBACK })
  await expect(toggle, '新建表单系统反馈提示语默认开启').toHaveAttribute('aria-checked', 'true')
  for (const enabled of finalState === 1 ? [2, 1] : [2]) {
    const label = enabled === 1 ? '开启系统反馈提示语' : '关闭系统反馈提示语'
    const payload = await saveByClick(args, toggle, label)
    expect(payload.submitted_config?.show_submission_status_text, `${label}保存参数`).toEqual({ enabled })
    expect((await args.readForm()).submitted_config?.show_submission_status_text, `${label}独立回读`).toEqual({ enabled })
    await expect(toggle, label).toHaveAttribute('aria-checked', String(enabled === 1))
  }
  return { enabled: finalState }
}

export async function configureSignatoryList(args, items, finalState) {
  const toggle = args.page.getByRole('switch', { name: SIGNATORY })
  const section = toggle.locator('xpath=ancestor::section[1]')
  await expect(toggle, '新建表单联署名单默认关闭').toHaveAttribute('aria-checked', 'false')
  await clickWhenReady(toggle)
  const choices = section.locator('button[title][aria-pressed]')
  const selected = items.find(item => item.type_code === 'radio' && !item.group_code)
  const excluded = items.find(item => item.type_code === 'id_card' && !item.group_code)
  flowExpect(Boolean(selected?.item_key && excluded?.item_key), '联署字段用例需要单选题和证件题').toBe(true)
  const choice = section.getByRole('button', { name: selected.label, exact: true })
  await expect(choice, '普通单选题可选入联署名单').toBeVisible()
  await expect(section.getByRole('button', { name: excluded.label, exact: true }), '证件题不可选入联署名单').toHaveCount(0)
  if (await choice.getAttribute('aria-pressed') !== 'true') await clickWhenReady(choice)
  for (const button of await choices.all()) {
    if (await button.getAttribute('title') !== selected.label && await button.getAttribute('aria-pressed') === 'true') {
      await clickWhenReady(button)
    }
  }
  await clickWhenReady(choice)
  await expect(choice, '最后一个展示字段不可取消').toHaveAttribute('aria-pressed', 'true')
  const payload = await saveByClick(args, section.getByRole('button', { name: CONFIRM }), '保存联署名单展示字段')
  const expected = { enabled: 1, item_keys: [selected.item_key] }
  expect(payload.ext_config?.signatory_list, '联署保存请求只包含所选题目').toMatchObject(expected)
  expect((await args.readForm()).ext_config?.signatory_list, '联署字段保存后独立回读').toMatchObject(expected)
  const disabled = await saveByClick(args, toggle, '关闭联署名单')
  expect(disabled.ext_config?.signatory_list, '关闭名单只保存开关').toEqual({ enabled: 2 })
  expect((await args.readForm()).ext_config?.signatory_list, '关闭名单后独立回读保留选定字段')
    .toMatchObject({ ...expected, enabled: 2 })
  await expect(choices, '关闭后隐藏字段选择器').toHaveCount(0)
  if (finalState === 1) {
    await clickWhenReady(toggle)
    await expect(choice, '重新开启后原有字段仍被选中').toHaveAttribute('aria-pressed', 'true')
    await expect(section.locator('button[title][aria-pressed="true"]'), '重新开启后仅保留原有字段').toHaveCount(1)
    const reopened = await saveByClick(args, section.getByRole('button', { name: CONFIRM }), '重新开启联署名单')
    expect(reopened.ext_config?.signatory_list, '重新开启名单应提交原有字段').toMatchObject(expected)
    expect((await args.readForm()).ext_config?.signatory_list, '重新开启后独立回读名单及原有字段').toMatchObject(expected)
  }
  return { ...expected, enabled: finalState }
}

export function assertSignatoryAndFeedbackSettings(form, settings) {
  if (settings.signatoryList) expect(form?.ext_config?.signatory_list, '名单开关及已选字段应保留').toMatchObject(settings.signatoryList)
  if (settings.systemFeedback) expect(form?.submitted_config?.show_submission_status_text, '系统反馈提示语开关应保留').toEqual(settings.systemFeedback)
}
