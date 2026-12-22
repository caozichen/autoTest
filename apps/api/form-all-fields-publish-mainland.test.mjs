import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWechatLock } from '../../scripts/support/mainland-openid-deduplication.mjs'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { initializeMainlandContactFields } from '../../scripts/form-all-fields-publish-mainland.ui.spec.mjs'
import { dismissFormOnboarding } from '../../scripts/form-all-fields-publish.ui.spec.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

const fields = ['username', 'mobile', 'email'].map(type =>
  `<div class="form-field" data-component-type="${type}" data-container-path="">${type}</div>`,
).join('')
const palette = '<button data-component-type="contactGroup">联系人</button>'

async function withPage(t, html) {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(html)
  return page
}

async function installContactDialog(page, {
  initialDelayMs = 0, replacementDelayMs = 0, saveDelayMs = 0,
  finalFields = fields, closeAfterSave = true,
} = {}) {
  await page.evaluate(options => {
    document.querySelector('[data-component-type="contactGroup"]').onclick = () => {
      document.body.dataset.paletteClicked = 'yes'
    }
    setTimeout(() => {
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      dialog.innerHTML = '<h2>是否收录联系人</h2><button>确认收录到联系人</button>'
      document.body.append(dialog)
      dialog.querySelector('button').onclick = () => {
        dialog.remove()
        setTimeout(() => {
          dialog.innerHTML = '<h2>联系人信息更新确认</h2>'
            + '<label><input type="radio" name="strategy" value="replace" checked>更新现有信息并记录变更</label>'
            + '<label><input type="radio" name="strategy" value="ignore">忽略，不更新</label><button>确定</button>'
          document.body.append(dialog)
          dialog.querySelector('button').onclick = () => {
            document.body.dataset.selected = dialog.querySelector('input:checked').value
            document.body.dataset.confirmations = String(Number(document.body.dataset.confirmations || 0) + 1)
            if (!options.closeAfterSave) return
            setTimeout(() => {
              if (!document.querySelector('.form-field')) {
                document.body.insertAdjacentHTML('beforeend', options.finalFields)
              }
              document.body.dataset.saved = 'yes'
              dialog.remove()
            }, options.saveDelayMs)
          }
        }, options.replacementDelayMs)
      }
    }, options.initialDelayMs)
  }, { initialDelayMs, replacementDelayMs, saveDelayMs, finalFields, closeAfterSave })
}

test('closes the optional mainland onboarding overlay before querying published forms', async t => {
  const page = await withPage(t, `<button>查询</button>
    <div role="dialog" aria-label="产品使用引导" style="position:fixed;inset:0;background:white">
      <button onclick="this.parentElement.remove()">关闭使用引导</button>
    </div>`)
  await dismissFormOnboarding(page)
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.getByRole('button', { name: '查询', exact: true }).click()
  await dismissFormOnboarding(page)
})

test('mainland: confirms both onboarding steps and waits for saving before using generated fields', async t => {
  const page = await withPage(t, palette)
  await installContactDialog(page, { saveDelayMs: 1200 })
  await initializeMainlandContactFields(page, () => {}, 8000)
  assert.equal(await page.locator('.form-field').count(), 3)
  assert.equal(await page.locator('body').getAttribute('data-selected'), 'ignore')
  assert.equal(await page.locator('body').getAttribute('data-saved'), 'yes')
  assert.equal(await page.locator('body').getAttribute('data-confirmations'), '1')
  assert.equal(await page.locator('body').getAttribute('data-palette-clicked'), null)
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('mainland: fields rendering first cannot bypass delayed collection and replacement dialogs', async t => {
  const page = await withPage(t, palette + fields)
  await installContactDialog(page, { initialDelayMs: 1700, replacementDelayMs: 1500, saveDelayMs: 500 })
  await initializeMainlandContactFields(page, () => {}, 10_000)
  assert.equal(await page.locator('body').getAttribute('data-saved'), 'yes')
  assert.equal(await page.locator('body').getAttribute('data-selected'), 'ignore')
  assert.equal(await page.locator('body').getAttribute('data-confirmations'), '1')
  assert.equal(await page.locator('body').getAttribute('data-palette-clicked'), null)
  assert.equal(await page.locator('.form-field').count(), 3)
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('mainland: missing onboarding fails even if all preset fields already exist', async t => {
  for (const markup of ['', fields]) {
    const page = await withPage(t, palette + markup)
    await page.evaluate(() => {
      document.querySelector('button').onclick = () => { document.body.dataset.paletteClicked = 'yes' }
    })
    await assert.rejects(initializeMainlandContactFields(page, () => {}, 1200), /Timeout/)
    assert.equal(await page.locator('body').getAttribute('data-palette-clicked'), null)
  }
})

test('mainland: incomplete or duplicate presets after confirmation fail without adding more fields', async t => {
  const firstField = fields.split('</div>')[0] + '</div>'
  for (const markup of ['', firstField, fields + firstField]) {
    const page = await withPage(t, palette)
    await installContactDialog(page, { finalFields: markup })
    const assertions = []
    let continued = false
    await assert.rejects(runWithAssertionRecorder('form-all-fields-publish-mainland',
      assertion => assertions.push(assertion), async () => {
        await initializeMainlandContactFields(page, () => {}, 10_000)
        continued = true
      }), /内地设计器应各有一道/)
    assert.equal(continued, false, 'Runner 记录断言后也必须停止初始化')
    assert.ok(assertions.some(assertion => assertion.status === 'failed'))
    assert.equal(await page.locator('body').getAttribute('data-palette-clicked'), null)
    assert.equal(await page.locator('body').getAttribute('data-confirmations'), '1')
  }
})

test('mainland: a failed save that leaves confirmation open must block initialization', async t => {
  const page = await withPage(t, palette + fields)
  await installContactDialog(page, { closeAfterSave: false })
  await assert.rejects(initializeMainlandContactFields(page, () => {}, 4500), /Timeout/)
  assert.equal(await page.locator('body').getAttribute('data-confirmations'), '1')
  assert.equal(await page.locator('body').getAttribute('data-saved'), null)
  assert.equal(await page.getByRole('dialog').count(), 1)
})

test('mainland: an existing replacement dialog must still be confirmed before proceeding', async t => {
  const page = await withPage(t, palette + fields
    + '<div role="dialog"><h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button></div>')
  await page.evaluate(() => {
    document.querySelector('[role="dialog"] button').onclick = () => {
      document.body.dataset.confirmed = 'yes'
      document.querySelector('[role="dialog"]').remove()
    }
  })
  await initializeMainlandContactFields(page, () => {}, 6000)
  assert.equal(await page.locator('body').getAttribute('data-confirmed'), 'yes')
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('内地启用微信 OpenID 时开关锁定并说明原因，移除判重后可操作', async t => {
  const page = await withPage(t, `
    <span aria-label="已选择微信OpenID作为判断重复维度，仅微信环境打开将保持开启且不可关闭">
      <button role="switch" aria-label="仅微信环境打开" data-state="checked" disabled></button>
    </span>`)
  const toggle = page.getByRole('switch', { name: '仅微信环境打开' })
  await assertWechatLock(toggle, true)
  await page.setContent('<button role="switch" aria-label="仅微信环境打开" data-state="unchecked"></button>')
  await assertWechatLock(toggle, false)
})

async function runOpenIdLinkageFixture(t, wechatEnabled) {
  const { checkMainlandOpenIdDeduplication } = await import('../../scripts/support/mainland-openid-deduplication.mjs')
  const page = await withPage(t, '')
  const draft = {
    status: 'draft', draft_revision_no: 1, edit_token: '0'.repeat(64),
    team: { region_code: 'cn', features: [
      { feature_code: 'weixin', enabled: wechatEnabled ? 1 : 2 },
      { feature_code: 'form_repeat_submit_limit', enabled: 1 },
    ] },
    submit_config: { frequency: { not_allow_multiple_submissions: { enabled: 2, condition: [] } } },
    ext_config: { weixin: { only_weixin_environment: 2 } },
  }
  const initial = structuredClone(draft)
  const locked = () => {
    const rule = draft.submit_config.frequency.not_allow_multiple_submissions
    return rule.enabled === 1 && rule.condition.includes('lingxi_openid')
  }
  let version = 0
  const rejected = []
  const ruleSaves = []
  await page.route('https://fixture.test/**', async route => {
    const request = route.request()
    if (request.method() === 'PUT') {
      const payload = request.postDataJSON()
      const frequency = payload.submit_config?.frequency
      const only = payload.ext_config?.weixin?.only_weixin_environment
      const wasLocked = locked()
      const code = frequency?.not_allow_multiple_submissions.condition.includes('unsupported_dimension')
        ? 800001 : wasLocked && !frequency && only === 2 ? 30002 : 0
      if (code) rejected.push(code)
      else {
        if (frequency) {
          draft.submit_config.frequency = frequency
          ruleSaves.push({ ...frequency.not_allow_multiple_submissions, wechatOnly: only })
        }
        if (wechatEnabled) {
          draft.ext_config.weixin.only_weixin_environment = locked() ? 1 : wasLocked ? 2 : only ?? draft.ext_config.weixin.only_weixin_environment
        }
        draft.edit_token = (++version).toString(16).padStart(64, '0')
      }
      return route.fulfill({ json: { code, data: { edit_token: draft.edit_token } } })
    }
    const body = `<meta charset="utf-8"><button data-menu-key="form">表单</button><button data-menu-key="wechat">微信</button>
      <main></main><script>
      let draft = ${JSON.stringify(draft)}
      const main = document.querySelector('main')
      const rule = () => draft.submit_config.frequency.not_allow_multiple_submissions
      async function save(payload, render) {
        await fetch('/api/be/form/1/config', {method:'PUT',headers:{Authorization:'Bearer fixture','Content-Type':'application/json'},body:JSON.stringify(payload)})
        Object.assign(draft, payload)
        render()
      }
      function form() {
        const active = rule().enabled === 1
        main.innerHTML = '<div class="fb-rounded-lg"><button role="switch" aria-label="是否允许多次提交开关" data-state="'+(active?'checked':'unchecked')+'">开关</button><button id="edit">编辑判断重复维度</button><article></article></div>'
        main.querySelector('button').onclick = () => active ? commit(2,rule().condition) : edit()
        main.querySelector('#edit').onclick = edit
      }
       function commit(enabled,condition) {
         const payload = {submit_config:{frequency:{not_allow_multiple_submissions:{enabled,condition}}}}
         const wasUsingOpenId = rule().enabled === 1 && rule().condition.includes('lingxi_openid')
         const usesOpenId = enabled === 1 && condition.includes('lingxi_openid')
         const wechatEnabled = draft.team.features.some(feature => feature.feature_code === 'weixin' && feature.enabled === 1)
         if (wechatEnabled && wasUsingOpenId !== usesOpenId) {
           payload.ext_config = {weixin:{only_weixin_environment:usesOpenId ? 1 : 2}}
         }
         save(payload, form)
      }
      function edit() {
        const el = main.querySelector('article')
        const options = {username:'姓名',mobile:'手机号',email:'邮箱',lingxi_openid:'微信 OpenID',ip:'IP'}
        el.innerHTML = Object.entries(options).map(([key,name]) => '<label><button role="checkbox" data-key="'+key+'" data-state="'+(rule().condition.includes(key)?'checked':'unchecked')+'">'+name+'</button></label>').join('') +
          '<p>开启/关闭该判断重复维度后，将自动开启/关闭仅微信环境打开的设置</p><button id="confirm">确认</button>'
        const selected = () => [...el.querySelectorAll('[data-state=checked]')].map(b=>b.dataset.key)
        const update = () => el.querySelector('p').hidden = !selected().includes('lingxi_openid')
        for(const b of el.querySelectorAll('[role=checkbox]')) b.onclick=()=>{ b.dataset.state=b.dataset.state==='checked'?'unchecked':'checked'; update() }
        update()
        el.querySelector('#confirm').onclick=()=>commit(1,selected())
      }
      function wechat() {
        const on=draft.ext_config.weixin.only_weixin_environment===1
        const locked=rule().enabled===1 && rule().condition.includes('lingxi_openid')
        main.innerHTML='<span aria-label="已选择微信OpenID作为判断重复维度，仅微信环境打开将保持开启且不可关闭"><button role="switch" aria-label="仅微信环境打开" data-state="'+(on?'checked':'unchecked')+'" '+(locked?'disabled':'')+'>微信限制</button></span>'
        main.querySelector('button').onclick=()=>save({ext_config:{weixin:{only_weixin_environment:on?2:1}}},wechat)
      }
      document.querySelector('[data-menu-key=form]').onclick=form
      document.querySelector('[data-menu-key=wechat]').onclick=wechat
      form()
      </script>`
    await route.fulfill({ contentType: 'text/html', body })
  })
  await page.goto('https://fixture.test/form-activity/settings?id=1')
  const result = await checkMainlandOpenIdDeduplication({
    page, formId: '1', logger() {}, setPhase() {}, readForm: async () => structuredClone(draft),
    inspectBusinessResponse: async response => {
      const body = await response.json()
      return { body, bodyValid: true, succeeded: body.code === 0 }
    },
  })
  assert.equal(result.skipped, false)
  assert.equal(result.teamWechatEnabled, wechatEnabled ? 1 : 2)
  assert.deepEqual(rejected, wechatEnabled ? [30002, 800001] : [800001])
  assert.deepEqual(draft.submit_config, initial.submit_config)
  assert.deepEqual(draft.ext_config, initial.ext_config)
  return ruleSaves
}

test('内地 OpenID 全流程按判重状态联动微信限制，切换 IP 后解锁并恢复初始草稿', async t => {
  const ruleSaves = await runOpenIdLinkageFixture(t, true)
  assert.deepEqual(ruleSaves.map(rule => rule.wechatOnly), [undefined, 1, undefined, 2, 1, 2, 2])
})

test('机构微信能力关闭时，内地 OpenID 判重保存省略微信环境限制', async t => {
  const ruleSaves = await runOpenIdLinkageFixture(t, false)
  assert.equal(ruleSaves.length, 6)
  assert.ok(ruleSaves.every(rule => rule.wechatOnly === undefined))
})
