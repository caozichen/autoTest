import assert from 'node:assert/strict'
import test from 'node:test'
import { createChoiceEnhancementContract, assertChoiceEnhancementPersistence,
  assertEnhancedSettingsPersistence, waitForResultQueryAccess } from '../../scripts/support/form-enhanced-settings.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'
import { expectedSubmissionScore, assertSubmissionScore } from '../../scripts/support/form-scoring.mjs'
import { assertSortedRows } from '../../scripts/support/submission-management-enhancements.mjs'

const scores = { radio: ['-1.25', '0.00'], checkbox: ['4.10', '6.20', '-0.50'], select: ['-2.00', '11.00'] }

function items() {
  return ['radio', 'checkbox', 'select'].map(type => ({
    item_key: `${type}-root`, type_code: type, group_code: '',
    option: { choices: Array.from({ length: type === 'checkbox' ? 3 : 2 }, (_, index) => ({
      value: `option_${index + 1}`, quantity: 9, remaining_quantity: 8,
      assigned_value: scores[type][index],
    })) },
    common_config: { option_value: { enabled: 1 }, option_quota: { enabled: 1 }, choice_supplement: { enabled: 1,
      option_values: Array.from({ length: type === 'checkbox' ? 3 : 2 }, (_, index) => `option_${index + 1}`) } },
  }))
}

async function failures(run) {
  const assertions = []
  await runWithAssertionRecorder('enhanced-settings', record => assertions.push(record), run)
  return assertions.filter(record => record.status === 'failed')
}

test('choice contract preserves ordinary options and ignores custom-option stock', () => {
  const definitions = items()
  definitions[0].option.choices.push({ value: 'option_other', quantity: null })
  const contract = createChoiceEnhancementContract(definitions)
  assert.equal(contract[0].choices.length, 2)
  assert.deepEqual(contract[1].supplementValues, ['option_1', 'option_2', 'option_3'])
  assert.deepEqual(contract[2].supplementValues, [])
  assert.equal(contract[0].choices[0].remaining_quantity, undefined)
})

test('choice contract rejects missing or disabled UI settings', () => {
  for (const mutate of [
    value => { value[0].common_config.option_quota.enabled = 2 },
    value => { value[1].option.choices[2].assigned_value = '0.50' },
    value => { value[0].option.choices[0].quantity = 8 },
    value => { value[1].common_config.choice_supplement.option_values.pop() },
  ]) {
    const definitions = items(); mutate(definitions)
    assert.throws(() => createChoiceEnhancementContract(definitions))
  }
})

test('independent readback ignores changing stock but detects altered quantity, identity or supplement options', async () => {
  const definitions = items()
  const contract = createChoiceEnhancementContract(definitions)
  definitions[0].option.choices[0].remaining_quantity = 0
  assert.equal((await failures(() => assertChoiceEnhancementPersistence(definitions, contract))).length, 0)
  for (const mutate of [
    value => { value[0].option.choices[0].quantity = 7 },
    value => { value[1].option.choices[1].assigned_value = '6.21' },
    value => { value[0].option.choices[0].value = 'different' },
    value => { value[1].common_config.choice_supplement.option_values.pop() },
  ]) {
    const changed = structuredClone(definitions); mutate(changed)
    assert.ok((await failures(() => assertChoiceEnhancementPersistence(changed, contract))).length > 0)
  }
})

test('sums distinct chosen options in cents and keeps zero distinct from unscored', () => {
  const contract = createChoiceEnhancementContract(items())
  const answers = { 'radio-root': { value: ['option_1'] }, 'checkbox-root': { value: ['option_1', 'option_1', 'option_3'] },
    'select-root': { value: ['option_2'] } }
  assert.equal(expectedSubmissionScore(contract, answers), '13.35')
  assert.equal(expectedSubmissionScore(contract, { ...answers, 'radio-root': { value: ['option_other'] },
    'checkbox-root': { value: [] }, 'select-root': { value: [] } }), '0.00')
  assert.equal(expectedSubmissionScore(undefined, answers), undefined)
  assert.doesNotThrow(() => assertSubmissionScore({ has_scoring: 2, total_score: null }, null))
  assert.throws(() => assertSubmissionScore({ has_scoring: 1, total_score: null }, '0.00'))
})

test('numeric score sorting handles negative and null values in both directions', () => {
  const rows = values => values.map(total_score => ({ total_score }))
  assertSortedRows(rows(['-1.00', '2.00', '11.00', null]), 'total_score')
  assertSortedRows(rows(['11.00', '2.00', '-1.00', null]), 'total_score', true)
  assert.throws(() => assertSortedRows(rows([null, '11.00']), 'total_score', true))
  assert.throws(() => assertSortedRows(rows(['11.00', '2.00']), 'total_score'))
})

test('message configuration readback rejects lost query restrictions and changed QR expiry', async () => {
  const enhancements = {
    resultDisplay: { enabled: 1, timings: ['before', 'after'], formats: ['percentage', 'count'], types: ['radio', 'checkbox', 'select'], collapsed: 2 },
    resultQuery: { enabled: 1, method: 'field', condition_item_keys: ['name', 'email'], result_item_keys: ['radio', 'checkbox'], page_content: '<p>查询</p>' },
    viewQrcode: { enabled: 1, title: '{{form_title}}', body: '说明', validity_days: 3 },
  }
  const form = { ext_config: { result_display: enhancements.resultDisplay, result_query: enhancements.resultQuery },
    notification_config: { submission_view_qrcode: enhancements.viewQrcode } }
  assert.equal((await failures(() => assertEnhancedSettingsPersistence(form, enhancements))).length, 0)
  for (const mutate of [
    value => { value.ext_config.result_query.condition_item_keys.pop() },
    value => { value.ext_config.result_query.result_item_keys.push('private-field') },
    value => { value.notification_config.submission_view_qrcode.validity_days = 30 },
  ]) {
    const changed = structuredClone(form); mutate(changed)
    assert.equal((await failures(() => assertEnhancedSettingsPersistence(changed, enhancements))).length, 1)
  }
})

function resultQuerySection({ isEnabled, notice, noticeVisible = true }) {
  return {
    getByRole: () => ({ isVisible: async () => true, isEnabled }),
    getByText: pattern => ({
      isVisible: async () => noticeVisible && pattern.test(notice),
      innerText: async () => notice,
    }),
  }
}

test('result query is skipped only when the disabled switch has a visible non-entitlement notice', async () => {
  const notice = '当前机构未开通「表单结果查询（短信）」。'
  assert.deepEqual(await waitForResultQueryAccess(resultQuerySection({ isEnabled: async () => false, notice })),
    { enabled: false, reason: notice })
  assert.deepEqual(await waitForResultQueryAccess(resultQuerySection({ isEnabled: async () => true, notice })),
    { enabled: true })

  for (const state of [{ notice: '保存中，请稍后' }, { notice, noticeVisible: false }]) {
    let checks = 0
    assert.deepEqual(await waitForResultQueryAccess(resultQuerySection({ ...state, isEnabled: async () => ++checks > 1 })),
      { enabled: true })
  }
})

test('explicit query skip still enforces result display and QR readback', async () => {
  const enhancements = { resultQuerySkipReason: '机构未开通', resultDisplay: { enabled: 1 }, viewQrcode: { validity_days: 3 } }
  const form = { ext_config: { result_display: { enabled: 1 }, result_query: { enabled: 2 } },
    notification_config: { submission_view_qrcode: { validity_days: 3 } } }
  assert.equal((await failures(() => assertEnhancedSettingsPersistence(form, enhancements))).length, 0)
  form.ext_config.result_display.enabled = 2
  form.notification_config.submission_view_qrcode.validity_days = 30
  assert.equal((await failures(() => assertEnhancedSettingsPersistence(form, enhancements))).length, 2)
})
