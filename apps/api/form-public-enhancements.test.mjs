import assert from 'node:assert/strict'
import test from 'node:test'
import { choiceStock, assertStockChange, assertSupplementPayload } from '../../scripts/support/form-public-enhancements.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

test('stock change distinguishes selected options, unchanged options and rejected submissions', async () => {
  const before = { radio: { a: 9, b: 9 }, checkbox: { a: 9, b: 9 } }
  const answers = { radio: { value: ['a'] }, checkbox: { value: ['a', 'b'] } }
  const after = { radio: { a: 8, b: 9 }, checkbox: { a: 8, b: 8 } }
  for (const [candidate, failures] of [[after, 0], [{ ...after, radio: { a: 8, b: 8 } }, 1], [before, 3]]) {
    const recorded = []
    await runWithAssertionRecorder('stock', entry => recorded.push(entry), () => assertStockChange(before, candidate, answers, '回归'))
    assert.equal(recorded.filter(entry => entry.status === 'failed').length, failures)
  }
})

test('choice stock includes only configured option quotas and does not mutate response', () => {
  const payload = { data: { items: [
    { item_key: 'r', type_code: 'radio', common_config: { option_quota: { enabled: 1 } }, option: { choices: [{ value: 'a', remaining_quantity: '8' }, { value: 'option_other' }] } },
    { item_key: 'off', type_code: 'checkbox', common_config: { option_quota: { enabled: 2 } } },
  ] } }
  const before = structuredClone(payload)
  assert.deepEqual(choiceStock(payload), { r: { a: 8 } })
  assert.deepEqual(payload, before)
})

test('supplement verification rejects missing text or text attached to unselected option', async () => {
  for (const [answer, failures] of [
    [{ value: ['a'], supplements: { a: '真实输入🙂' } }, 0],
    [{ value: ['a'], supplements: {} }, 1],
    [{ value: ['b'], supplements: { a: '真实输入🙂' } }, 1],
  ]) {
    const recorded = []
    await runWithAssertionRecorder('supplement', entry => recorded.push(entry), () =>
      assertSupplementPayload({ r: answer }, { r: ['真实输入🙂'] }))
    assert.equal(recorded.filter(entry => entry.status === 'failed').length, failures)
  }
})
