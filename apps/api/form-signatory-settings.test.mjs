import assert from 'node:assert/strict'
import test from 'node:test'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { configureSignatoryList, configureSystemFeedback, assertSignatoryAndFeedbackSettings } from '../../scripts/support/form-signatory-settings.mjs'

test('saves the selected public field, preserves it on disable, and persists both system feedback states', async t => {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const items = [
    { type_code: 'radio', item_key: 'choice', label: '单选' },
    { type_code: 'email', item_key: 'email', label: '邮箱' },
    { type_code: 'id_card', item_key: 'identity', label: '证件' },
  ]
  const form = { ext_config: {}, submitted_config: {} }
  const writes = []
  await page.route('http://fixture.test/be/form/example/config', async route => {
    const body = route.request().postDataJSON()
    writes.push(body)
    if (body.ext_config) form.ext_config.signatory_list = { ...form.ext_config.signatory_list, ...body.ext_config.signatory_list }
    if (body.submitted_config) Object.assign(form.submitted_config, body.submitted_config)
    await route.fulfill({ json: { code: 0 } })
  })
  await page.route('http://fixture.test/settings', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <section>
      <button id="list" role="switch" aria-label="显示联署名单" aria-checked="false"></button>
      <div id="fields"></div>
    </section>
    <button id="feedback" role="switch" aria-label="系统反馈提示语" aria-checked="true"></button>
    <script>
      const save = body => fetch('/be/form/example/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const list = document.querySelector('#list'), fields = document.querySelector('#fields'), feedback = document.querySelector('#feedback')
      let selectedKeys = ['choice', 'email']
      list.onclick = async () => {
        const enable = list.getAttribute('aria-checked') !== 'true'
        list.setAttribute('aria-checked', enable)
        if (!enable) {
          fields.replaceChildren()
          await save({ ext_config: { signatory_list: { enabled: 2 } } })
          return
        }
        for (const [key,label] of [['choice','单选'],['email','邮箱']]) {
          const button = document.createElement('button')
          button.title = label
          button.textContent = label
          button.dataset.key = key
          button.setAttribute('aria-pressed', String(selectedKeys.includes(key)))
          button.onclick = () => {
            if (fields.querySelectorAll('[aria-pressed="true"]').length > 1) button.setAttribute('aria-pressed','false')
          }
          fields.append(button)
        }
        const confirm = document.createElement('button')
        confirm.textContent = '确认'
        confirm.onclick = () => {
          selectedKeys = [...fields.querySelectorAll('[aria-pressed="true"]')].map(button => button.dataset.key)
          return save({ ext_config: { signatory_list: { enabled: 1, item_keys: selectedKeys } } })
        }
        fields.append(confirm)
      }
      feedback.onclick = () => {
        const enable = feedback.getAttribute('aria-checked') !== 'true'
        feedback.setAttribute('aria-checked', enable)
        return save({ submitted_config: { show_submission_status_text: { enabled: enable ? 1 : 2 } } })
      }
    </script>` }))
  await page.goto('http://fixture.test/settings')
  const args = { page, formId: 'example', readForm: async () => structuredClone(form),
    inspectBusinessResponse: async response => ({ succeeded: Number((await response.json()).code) === 0 }) }
  const signatoryList = await configureSignatoryList(args, items, 2)
  const systemFeedback = await configureSystemFeedback(args, 1)
  assertSignatoryAndFeedbackSettings(form, { signatoryList, systemFeedback })
  assert.deepEqual(writes.map(body => body.ext_config?.signatory_list ?? body.submitted_config.show_submission_status_text),
    [{ enabled: 1, item_keys: ['choice'] }, { enabled: 2 }, { enabled: 2 }, { enabled: 1 }])
  await page.reload()
  writes.length = 0
  delete form.ext_config.signatory_list
  const readStates = []
  const reopened = await configureSignatoryList({ ...args, readForm: async () => {
    const state = await args.readForm()
    readStates.push(state.ext_config.signatory_list)
    return state
  } }, items, 1)
  const enabled = { enabled: 1, item_keys: ['choice'] }
  assert.deepEqual(reopened, enabled)
  assert.deepEqual(writes.map(body => body.ext_config.signatory_list), [enabled, { enabled: 2 }, enabled])
  assert.deepEqual(readStates, [enabled, { enabled: 2, item_keys: ['choice'] }, enabled])
})
