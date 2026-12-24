// Old editors wrap the switch; newer ones link a sibling with label[for].
export function designerSwitch(page, label) {
  const aside = page.locator('.fb-edit-aside')
  const nested = aside.locator('label').filter({ hasText: label }).getByRole('switch')
  // Some wrappers don't expose the labelled control to getByLabel. Match only
  // the row containing the label, never a switch elsewhere in the panel.
  const row = aside.locator('div').filter({
    has: page.locator(':scope > span > label[for]').filter({ hasText: label }),
  })
  return nested.or(row.getByRole('switch'))
}
