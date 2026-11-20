import { expect as flowExpect } from './environment-timeouts.mjs'

export const OPTION_SCORES = {
  radio: ['-1.25', '0.00'],
  checkbox: ['4.10', '6.20', '-0.50'],
  select: ['-2.00', '11.00'],
}

export function expectedSubmissionScore(choices, answers) {
  // Pipelines created before scoring have no assignedScore in the persisted contract.
  if (!choices?.some(item => item.choices.some(option => option.assignedScore !== undefined))) return undefined
  let cents = 0
  for (const item of choices) {
    const selected = answers?.[item.itemKey]?.value
    flowExpect(Array.isArray(selected), `计分题 ${item.itemKey} 必须提供实际答案`).toBe(true)
    for (const value of new Set(selected)) {
      if (['-1', 'option_other'].includes(String(value))) continue
      const option = item.choices.find(entry => entry.value === value)
      flowExpect(option?.assignedScore, `计分题 ${item.itemKey} 必须引用已配置分数的选项`).toMatch(/^-?\d+\.\d{2}$/)
      cents += Math.round(Number(option.assignedScore) * 100)
    }
  }
  return (cents / 100).toFixed(2)
}

export function assertSubmissionScore(record, expected, label = '提报') {
  if (expected === undefined) return
  flowExpect(record?.has_scoring, `${label}计分状态`).toBe(expected === null ? 2 : 1)
  flowExpect(record?.total_score, `${label}总分必须匹配独立计算值`).toBe(expected)
}
