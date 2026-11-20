// Remaining stock is a response projection, not a persisted question setting.
// Keep quantity, option order/identity, and every other field intact.
export function stableChoiceOptions(option) {
  if (!option || typeof option !== 'object' || !Array.isArray(option.choices)) return option
  return { ...option, choices: option.choices.map(choice => {
    if (!choice || typeof choice !== 'object') return choice
    const { remaining_quantity, ...definition } = choice
    return definition
  }) }
}
