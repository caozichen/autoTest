import assert from 'node:assert/strict'
import test from 'node:test'
import { assertShareChannelPersistence } from '../../scripts/support/form-settings-channels.mjs'
import { stableChoiceOptions } from '../../scripts/support/form-choice-contract.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

test('1112 channel readback keeps iframe and rejects lost or changed templates', async () => {
  const saved = [{ code: 'a', title: '渠道', link: 'https://form.test/?id=f&channel_code=a', short_link: 'https://1xi.co/a', iframe: '<iframe src="__CHANNEL_LINK__"></iframe>' }]
  for (const [iframe, expectedFailures] of [[saved[0].iframe, 0], [undefined, 1], ['', 1], ['wrong', 1]]) {
    const assertions = []
    await runWithAssertionRecorder('channel', a => assertions.push(a), () =>
      assertShareChannelPersistence([{ ...saved[0], iframe, id: 'server-id', enabled: 1 }], saved))
    assert.equal(assertions.filter(a => a.status === 'failed').length, expectedFailures)
  }
  const { iframe, ...legacy } = saved[0]
  assertShareChannelPersistence([{ ...legacy, id: 'server-id' }], [legacy])
})

test('only response stock is volatile; quantity, supplement settings and identity stay protected', () => {
  const original = { choices: [{ value: 'a', quantity: 2, remaining_quantity: 2, remark: '说明' }], other: { remaining_quantity: 9 } }
  const changedStock = { ...original, choices: [{ ...original.choices[0], remaining_quantity: 0 }] }
  assert.deepEqual(stableChoiceOptions(original), stableChoiceOptions(changedStock))
  for (const changed of [{ quantity: 3 }, { value: 'b' }, { remark: 'changed' }]) {
    assert.notDeepEqual(stableChoiceOptions(original), stableChoiceOptions({ ...original, choices: [{ ...original.choices[0], ...changed }] }))
  }
  assert.equal(original.choices[0].remaining_quantity, 2)
  assert.equal(stableChoiceOptions(original).other.remaining_quantity, 9)
})
