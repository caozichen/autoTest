import { isDeepStrictEqual } from 'node:util'
import { expect } from './recorded-expect.mjs'
import { expect as flowExpect, scaleTimeout } from './environment-timeouts.mjs'
import { openFormSettingsMenu, reloadSavedFormPage } from './form-navigation.mjs'
import { clickWhenReady, waitForUiReady } from './ui-readiness.mjs'

const RULE_SWITCH = /^(是否允许多次提交开关|是否允許多次提交開關|Multiple submissions switch)$/i
const RULE_EDIT = /^(编辑判断重复维度|編輯判斷重覆維度|Edit duplicate criteria)$/i
const WECHAT_SWITCH = /^(仅微信环境打开|僅微信環境打開|Open in WeChat only)$/i
const OPEN_ID_HELP = /^(开启\/关闭该判断重复维度后，将自动开启\/关闭仅微信环境打开的设置|開啟\/關閉此判斷重覆維度後，將自動開啟\/關閉「僅微信環境打開」設定|Turning this duplicate criterion on or off automatically turns "Open in WeChat only" on or off\.)$/i
const OPEN_ID = 'lingxi_openid'
const ON = 1
const OFF = 2
const INVALID_DIMENSION_CODE = 800001
const PARAMETER_ERROR = 30002
const LOCK_REASON = /已选择微信\s*OpenID作为判断重复维度，仅微信环境打开将保持开启且不可关闭|已選擇微信\s*OpenID作為判斷重覆維度，僅微信環境打開將保持開啟且不可關閉|WeChat OpenID is selected as a duplicate criterion, so "Open in WeChat only" stays on and cannot be turned off\./i

export async function assertWechatLock(wechatToggle, locked) {
  if (!locked) {
    await flowExpect(wechatToggle, '未启用 OpenID 判重时应允许独立设置微信环境').toBeEnabled()
    return
  }
  await flowExpect(wechatToggle, 'OpenID 判重期间仅微信环境打开应保持开启').toHaveAttribute('data-state', 'checked')
  await flowExpect(wechatToggle, 'OpenID 判重期间微信环境开关应锁定').toBeDisabled()
  await flowExpect(wechatToggle.locator('..'), '锁定提示应说明必须先移除微信 OpenID 判重')
    .toHaveAttribute('aria-label', LOCK_REASON)
}

function settingsFrom(form) {
  const frequency = form?.submit_config?.frequency ?? null
  const rule = frequency?.not_allow_multiple_submissions
  return {
    enabled: Number(rule?.enabled ?? OFF),
    condition: rule?.condition ?? [],
    wechatOnly: Number(form?.ext_config?.weixin?.only_weixin_environment ?? OFF),
    frequency,
  }
}

function assertSettings(actual, expected, label) {
  expect(actual, label).toEqual(expected)
  flowExpect(actual, label).toEqual(expected)
}

function teamFeatureValue(form, code) {
  const features = form.team?.features
  const value = Array.isArray(features) ? features.find(feature => feature.feature_code === code)?.enabled : undefined
  return value == null ? null : Number(value)
}

export function assertPublishedOpenIdDeduplication(form, evidence) {
  if (!evidence || evidence.skipped) return
  assertSettings(settingsFrom(form), evidence.original, '发布后回读应保持原有判重和微信环境配置')
  assertSettings(teamFeatureValue(form, 'weixin'), evidence.teamWechatEnabled, '发布后机构微信能力状态应保持原值')
}

export async function checkMainlandOpenIdDeduplication({ page, formId, logger, inspectBusinessResponse, readForm, setPhase }) {
  const original = await readForm()
  const region = original?.team?.region_code
  flowExpect(typeof region === 'string' && region.length > 0, '表单详情应明确返回机构地区').toBe(true)
  if (region !== 'cn') {
    logger('info', '当前机构地区非内地，跳过微信 OpenID 判重联动')
    return { skipped: true, reason: 'non-mainland-team' }
  }

  setPhase('微信 OpenID 判重联动')
  const toggle = page.getByRole('switch', { name: RULE_SWITCH })
  const openRule = () => openFormSettingsMenu(page, 'form', { ready: toggle, formId, logger })
  if (teamFeatureValue(original, 'form_repeat_submit_limit') !== ON) {
    await openFormSettingsMenu(page, 'form', { formId, logger })
    await flowExpect(toggle, '机构未启用多次提交限制时应隐藏判重开关').toBeHidden()
    logger('info', '当前机构未启用多次提交限制，已检查开关隐藏')
    return { skipped: true, reason: 'repeat-submit-feature-unavailable' }
  }

  flowExpect(original.status, '微信 OpenID 联动只在本次新建的未发布草稿上验证').toBe('draft')
  const initial = settingsFrom(original)
  assertSettings({ enabled: initial.enabled, wechatOnly: initial.wechatOnly },
    { enabled: OFF, wechatOnly: OFF }, '新建草稿应允许多次提交及非微信环境访问')
  const teamWechatEnabled = teamFeatureValue(original, 'weixin')
  const wechatEnabled = teamWechatEnabled === ON
  const card = toggle.locator('xpath=ancestor::div[contains(@class,"fb-rounded-lg")][1]')
  const edit = card.getByRole('button', { name: RULE_EDIT })
  const confirm = card.getByRole('button', { name: /^(确认|確定|確認|确定|Confirm)$/i })
  const wechatToggle = page.getByRole('switch', { name: WECHAT_SWITCH })
  const origin = new URL(page.url()).origin
  const checks = []
  let committedRule = initial
  let lastSave
  let saveAttempted = false

  function readSaveResponse(action) {
    const responsePending = page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === 'PUT' && url.origin === origin && !url.search
        && url.pathname.endsWith(`/be/form/${encodeURIComponent(formId)}/config`)
    }, { timeout: scaleTimeout(45_000) })
    responsePending.catch(() => undefined)
    return Promise.all([responsePending, action()]).then(([response]) => response)
  }

  async function save(label, action, assertPayload) {
    saveAttempted = true
    const response = await readSaveResponse(action)
    const outcome = await inspectBusinessResponse(response, label)
    flowExpect(outcome.bodyValid && outcome.succeeded, `${label}应返回 HTTP 成功及业务码 0`).toBe(true)
    lastSave = { request: response.request(), editToken: outcome.body?.data?.edit_token }
    assertPayload?.(response.request().postDataJSON())
    await waitForUiReady(page)
  }

  async function readDraft() {
    const form = await readForm()
    assertSettings(form?.status, 'draft', 'OpenID 专项回读应属于未发布草稿')
    assertSettings(teamFeatureValue(form, 'weixin'), teamWechatEnabled, '机构微信能力状态应保持原值')
    return form
  }

  async function saveRule(enabled, condition, wechatOnly, label) {
    const wasUsingOpenId = committedRule.enabled === ON && committedRule.condition.includes(OPEN_ID)
    const usesOpenId = enabled === ON && condition.includes(OPEN_ID)
    let expectedWechatOnly
    if (wechatEnabled && wasUsingOpenId !== usesOpenId) {
      expectedWechatOnly = usesOpenId ? ON : OFF
    }
    if (enabled === ON) {
      if (await toggle.getAttribute('data-state') !== 'checked') await clickWhenReady(toggle)
      else await clickWhenReady(edit)
      const checkboxes = [
        ['姓名|Name', 'username'],
        ['手机号|手機號碼|Mobile', 'mobile'],
        ['邮箱|郵箱|電郵|Email', 'email'],
        ['微信\\s*OpenID|WeChat OpenID', OPEN_ID],
        ['IP', 'ip'],
      ]
      for (const [name, key] of checkboxes) {
        const checkbox = card.locator('label').filter({ hasText: new RegExp(`^(?:${name})$`, 'i') }).getByRole('checkbox')
        await flowExpect(checkbox, `${label}的判重维度 ${key} 应可见`).toBeVisible()
        const checked = condition.includes(key)
        if (await checkbox.getAttribute('data-state') !== (checked ? 'checked' : 'unchecked')) {
          await clickWhenReady(checkbox)
        }
      }
      const linkageHelp = card.getByText(OPEN_ID_HELP)
      if (condition.includes(OPEN_ID)) {
        await expect(linkageHelp, '勾选微信 OpenID 时应显示微信环境联动说明').toBeVisible()
      } else {
        await expect(linkageHelp, '移除微信 OpenID 后应收起微信环境联动说明').toBeHidden()
      }
    }
    await save(label, () => clickWhenReady(enabled === ON ? confirm : toggle), payload => {
      const rule = settingsFrom(payload)
      assertSettings({ enabled: rule.enabled, condition: [...rule.condition].sort() },
        { enabled, condition: [...condition].sort() }, `${label}请求应保存指定判重规则`)
      assertSettings(payload?.ext_config?.weixin?.only_weixin_environment, expectedWechatOnly,
        `${label}的保存请求应按 OpenID 判重状态变化联动微信环境限制`)
    })
    const actual = settingsFrom(await readDraft())
    assertSettings({ enabled: actual.enabled, condition: [...actual.condition].sort(), wechatOnly: actual.wechatOnly },
      { enabled, condition: [...condition].sort(), wechatOnly }, `${label}后草稿独立回读应匹配`)
    committedRule = actual
    checks.push({ label, ...actual })
  }

  async function openWechatSettings(expected, locked = false) {
    // The rule card updates its own state; reload to mount WeChat settings from persisted data.
    await reloadSavedFormPage(page, { label: '联动保存后刷新微信环境设置' })
    await openFormSettingsMenu(page, 'wechat', { ready: wechatToggle, formId, logger })
    await flowExpect(wechatToggle, '微信环境开关应回显联动后的状态')
      .toHaveAttribute('data-state', expected === ON ? 'checked' : 'unchecked')
    await assertWechatLock(wechatToggle, locked)
  }

  async function setWechatOnly(wechatOnly) {
    await openWechatSettings(wechatOnly === ON ? OFF : ON)
    await save('单独设置微信环境限制', () => clickWhenReady(wechatToggle), payload => {
      flowExpect(Number(payload?.ext_config?.weixin?.only_weixin_environment),
        '微信环境设置请求应使用选定值').toBe(wechatOnly)
    })
    const actual = settingsFrom(await readDraft())
    assertSettings(actual.wechatOnly, wechatOnly, '微信环境独立设置应保存')
    checks.push({ label: '单独设置微信环境限制', ...actual })
    await openRule()
  }

  async function requestDraftChange(current, frequency, wechatOnly) {
    const revisionNo = Number(current?.draft_revision_no)
    flowExpect(Number.isInteger(revisionNo) && revisionNo > 0, 'OpenID 专项应使用有效草稿版本').toBe(true)
    flowExpect(current?.edit_token === lastSave?.editToken && /^[a-f0-9]{64}$/.test(lastSave?.editToken ?? ''),
      'OpenID 专项应持有最后一次专项成功保存的编辑令牌').toBe(true)
    const url = lastSave.request.url()
    const authorization = await lastSave.request.headerValue('authorization')
    flowExpect(Boolean(authorization), 'OpenID 专项应使用同一后台会话').toBe(true)
    const payload = {
      revision_no: revisionNo,
      expected_edit_token: lastSave.editToken,
      ...(frequency === undefined ? {} : { submit_config: { frequency } }),
      ...(wechatOnly == null ? {} : {
        ext_config: { weixin: { only_weixin_environment: wechatOnly } },
      }),
    }
    await page.evaluate(async ({ url, authorization, payload }) => {
      const response = await fetch(url, {
        method: 'PUT',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      await response.text()
    }, { url, authorization, payload })
  }

  async function verifyRejectedChange(label, expectedCode, frequency, wechatOnly) {
    const before = await readDraft()
    const response = await readSaveResponse(() => requestDraftChange(before, frequency, wechatOnly))
    const body = await response.json()
    const code = Number(body?.code)
    if (response.ok() && code === 0) {
      lastSave = { request: response.request(), editToken: body?.data?.edit_token }
    }
    const after = await readDraft()
    assertSettings({ http: response.status(), code }, { http: 200, code: expectedCode }, label)
    assertSettings(settingsFrom(after), settingsFrom(before), '被拒绝的保存应保留原有判重及微信限制')
    const editTokenPreserved = after.edit_token === before.edit_token
    assertSettings(editTokenPreserved, true, '被拒绝的保存应保留草稿编辑令牌')
    assertSettings(after.draft_revision_no, before.draft_revision_no, '被拒绝的保存应保留草稿版本号')
    checks.push({ label, http: response.status(), code, editTokenPreserved,
      draftRevision: after.draft_revision_no })
  }

  async function restore() {
    const current = await readDraft()
    if (isDeepStrictEqual(settingsFrom(current), initial)) return
    await save('恢复新建草稿的判重和微信设置',
      () => requestDraftChange(current, initial.frequency, wechatEnabled ? initial.wechatOnly : undefined))
    assertSettings(settingsFrom(await readDraft()), initial, '发布前草稿应恢复原有判重和微信环境设置')
  }

  await openRule()
  let checkError
  try {
    if (wechatEnabled) {
      await setWechatOnly(ON)
      await saveRule(ON, ['ip'], ON, '仅启用 IP 判重时保留手动微信环境限制')
      await setWechatOnly(OFF)
    }
    await saveRule(ON, [OPEN_ID], wechatEnabled ? ON : OFF, '启用微信 OpenID 判重')
    if (wechatEnabled) {
      await openWechatSettings(ON, true)
      // 仅提交微信设置，确保拒绝原因是已保存的 OpenID 规则。
      await verifyRejectedChange('拒绝在 OpenID 判重期间关闭微信环境限制', PARAMETER_ERROR, undefined, OFF)
      await openRule()
    }
    await saveRule(ON, [OPEN_ID, 'ip'], wechatEnabled ? ON : OFF, '保留微信 OpenID 增加 IP 判重')
    if (wechatEnabled) {
      await openWechatSettings(ON, true)
      await openRule()
    }
    await saveRule(ON, ['ip'], OFF, '移除微信 OpenID 判重维度')
    if (wechatEnabled) {
      await openWechatSettings(OFF)
      await openRule()
    }
    await saveRule(ON, [OPEN_ID, 'ip'], wechatEnabled ? ON : OFF, '再次启用微信 OpenID 判重')
    await saveRule(OFF, [OPEN_ID, 'ip'], OFF, '关闭整条判重规则')
    if (wechatEnabled) {
      await openWechatSettings(OFF)
      await openRule()
    }
    await verifyRejectedChange('拒绝无效判重维度', INVALID_DIMENSION_CODE, {
      not_allow_multiple_submissions: { enabled: ON, condition: [OPEN_ID, 'unsupported_dimension'] },
    })
  } catch (error) {
    checkError = error
  }
  if (saveAttempted) {
    try {
      await restore()
    } catch (error) {
      if (!checkError) throw error
      throw new AggregateError([checkError, error], `${checkError.message}\n草稿配置恢复失败：${error.message}`)
    }
  }
  if (checkError) throw checkError
  await reloadSavedFormPage(page, { label: '恢复 OpenID 专项设置后刷新' })
  await openRule()
  await flowExpect(toggle, '发布前判重开关应显示为关闭').toHaveAttribute('data-state', 'unchecked')
  assertSettings(settingsFrom(await readDraft()), initial, '刷新后草稿应保留原有判重和微信环境设置')
  logger('success', '内地微信 OpenID 判重联动已检查，并恢复发布草稿设置', { formId, teamWechatEnabled })
  return { skipped: false, teamWechatEnabled, original: initial, checks }
}
