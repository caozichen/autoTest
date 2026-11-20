import assert from 'node:assert/strict'
import test from 'node:test'
import { assertCopiedConfiguration, inheritanceSettings } from '../../scripts/support/form-copy-inheritance.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

function fixture(remaining = 0) {
  return { data: { form: {
    title: '源表单', ext_config: {
      result_display: { enabled: 1, timings: ['before', 'after'], formats: ['count'], types: ['radio'], collapsed: 2 },
      result_query: { enabled: 1, method: 'field', condition_item_keys: ['name'], result_item_keys: ['radio'], page_content: '<p>查询正文</p>' },
    }, notification_config: { submission_view_qrcode: { enabled: 1, title: '{{form_title}}', body: '说明', validity_days: 3 } },
  }, items: ['radio', 'checkbox', 'select'].map(type => ({ item_key: type, type_code: type,
    common_config: { option_quota: { enabled: 1 } },
    option: { choices: [{ value: 'a', name: '选项', quantity: 5, remaining_quantity: remaining }] },
  })) } }
}

async function failures(source, copy) {
  const results = []
  await runWithAssertionRecorder('inheritance', result => results.push(result),
    () => assertCopiedConfiguration(source, copy))
  return results.filter(result => result.status === 'failed')
}

test('UI-created copy must preserve settings but reset consumed option quotas', async () => {
  const source = fixture(0)
  const copy = fixture(5)
  copy.data.form.title = '已修改的模板名称'
  assert.equal((await failures(source, copy)).length, 0)
  for (const type of ['radio', 'checkbox', 'select']) {
    const broken = structuredClone(copy)
    broken.data.items.find(item => item.type_code === type).option.choices[0].remaining_quantity = 0
    assert.equal((await failures(source, broken)).length, 1)
  }
})

test('missing stock, changed quota and lost result configurations are failures', async () => {
  const source = fixture(0)
  for (const change of [
    copy => { delete copy.data.items[0].option.choices[0].remaining_quantity },
    copy => { copy.data.items[0].option.choices[0].quantity = 6 },
    copy => { copy.data.form.ext_config.result_query.result_item_keys = [] },
    copy => { copy.data.form.ext_config.result_display.enabled = 2 },
    copy => { copy.data.form.notification_config.submission_view_qrcode.validity_days = 7 },
  ]) {
    const copy = fixture(5)
    change(copy)
    assert.ok((await failures(source, copy)).length > 0)
  }
})

test('untouched disabled sections equal explicit defaults without discarding stored disabled settings', () => {
  const defaults = inheritanceSettings({ data: { form: {} } })
  assert.deepEqual(defaults, inheritanceSettings({ data: { form: {
    ext_config: { result_display: { enabled: 2 }, result_query: { enabled: 2 } },
    notification_config: { submission_view_qrcode: { enabled: 2 } },
  } } }))
  assert.notDeepEqual(defaults, inheritanceSettings({ data: { form: {
    notification_config: { submission_view_qrcode: { enabled: 2, validity_days: 3 } },
  } } }))
})
