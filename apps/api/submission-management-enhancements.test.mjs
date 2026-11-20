import test from 'node:test'
import assert from 'node:assert/strict'
import { parseChoiceSupplements, expectedSupplementEditSnapshot, assertSortedRows, choiceSearchLabel } from '../../scripts/support/submission-management-enhancements.mjs'
import { runWithAssertionRecorder } from '../../scripts/support/recorded-expect.mjs'

test('choice filters use option labels while preserving label parentheses', () => {
  assert.equal(choiceSearchLabel('选项（正式）（备注，带分隔符🙂）、另一项', { option_1: '备注，带分隔符🙂' }), '选项（正式）')
  assert.equal(choiceSearchLabel('选项（原有括号），另一项'), '选项（原有括号）')
})

test('supplement assertions reject malformed or overlength maps', () => {
  assert.deepEqual(parseChoiceSupplements({ radio: { a: '补充🙂' } }), { radio: { a: '补充🙂' } })
  for (const value of [[], { radio: [] }, { radio: { a: 1 } }, { radio: { a: '🙂'.repeat(1001) } }]) {
    assert.throws(() => parseChoiceSupplements(value), /choiceSupplements/)
  }
})

test('expected supplement edits preserve selections, other supplements and unrelated answers', () => {
  const before = { formId: 'form', submissionId: 'answer', revisionNo: 1, items: [
    { item_key: 'radio', option: { choices: [{ value: 'a', quantity: 9 }] }, value: [{ answer: { value: ['a'], supplements: { a: '原补充', b: '其他原补充' } } }] },
    { item_key: 'file', value: [{ answer: { id: 13, url: 'https://example.test/file' } }] },
  ] }
  const original = structuredClone(before)
  const expected = expectedSupplementEditSnapshot(before, { radio: { a: '编辑后补充' } })
  assert.deepEqual(before, original)
  assert.equal(expected.items[0].value[0].answer.supplements.a, '编辑后补充')
  assert.equal(expected.items[0].value[0].answer.supplements.b, '其他原补充')
  assert.deepEqual(expected.items[0].value[0].answer.value, ['a'])
  assert.deepEqual(expected.items[1], before.items[1])
  assert.throws(() => expectedSupplementEditSnapshot(before, { radio: { unknown: '错误' } }), /原来已有/)
})

test('sorting validates actual numeric order, missing values and both directions', async () => {
  for (const [values, descending, failures] of [
    [[1, 2, 10], false, 0], [[1, 10, 2], false, 1], [[10, 2, 1], true, 0], [[1, 2], true, 1],
  ]) {
    const records = []
    await runWithAssertionRecorder('sorting', item => records.push(item), () =>
      assertSortedRows(values.map(revision_no => ({ revision_no })), 'revision_no', descending))
    assert.equal(records.filter(item => item.status === 'failed').length, failures)
  }
  assert.throws(() => assertSortedRows([{ revision_no: 1 }], 'revision_no'), /至少两份/)
})
