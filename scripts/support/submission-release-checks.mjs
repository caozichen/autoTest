import { expect, scaleTimeout } from './environment-timeouts.mjs'
import { clickWhenReady } from './ui-readiness.mjs'

const channels = {
  'zh-CN': ['发短信', '发邮件'],
  'zh-HK': ['發短訊', '發電郵'],
  'en-US': ['Send SMS', 'Send Email'],
}

export async function checkContactNotification(page, row, enabled, locale, environmentCode) {
  const button = page.locator('.submission-preview-notify-button')
  if (!enabled) {
    await expect(button, '机构关闭联系人通知时不应显示发通知入口').toHaveCount(0)
    return { enabled: false }
  }
  await expect(button, '未选择联系人时发通知应禁用').toBeDisabled()
  const label = row.locator('label.arco-checkbox')
  const checkbox = label.locator('input[type="checkbox"]')
  await clickWhenReady(label)
  await expect(checkbox).toBeChecked()
  await expect(button, '选中目标联系人后发通知应可用').toBeEnabled()
  await clickWhenReady(button)
  const options = page.locator('.arco-dropdown:visible .arco-dropdown-option')
  const [sms, email] = channels[locale]
  if (environmentCode === 'CN_PROD') {
    await expect(options, '内地生产的联系人通知只提供短信、邮件两种渠道').toHaveText([sms, email])
  } else {
    await expect(options.filter({ hasText: email }), '联系人通知应提供邮件渠道').toHaveText(email)
    await expect(options.filter({ hasText: /微信|WeChat/i }), '联系人通知应移除微信入口').toHaveCount(0)
  }
  const visibleChannels = await options.allTextContents()
  await clickWhenReady(button)
  await clickWhenReady(label)
  await expect(checkbox).not.toBeChecked()
  await expect(button, '取消全部选择后通知入口应再次禁用').toBeDisabled()
  return { enabled: true, channels: visibleChannels.map(text => text.trim()) }
}

export async function checkAttachmentDownload(page, root, filename) {
  const link = root.getByRole('link', { name: filename, exact: true })
  await expect(link, '应按本次上传的完整原文件名唯一定位附件').toHaveCount(1)
  await expect(link, '附件下载属性应保留上传原名').toHaveAttribute('download', filename)
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: scaleTimeout(30_000) }),
    clickWhenReady(link),
  ])
  expect(download.suggestedFilename(), 'Chrome 实际下载的文件名应与上传原名一致').toBe(filename)
  expect(await download.failure(), '浏览器应完成附件下载').toBeNull()
  await download.delete()
  return filename
}

const revisionLabels = {
  'zh-CN': { compare: '版本比较', swap: '交换比较方向', added: '新增', removed: '删除', missing: '无', empty: '空', close: '关闭' },
  'zh-HK': { compare: '版本比較', swap: '交換比較方向', added: '新增', removed: '刪除', missing: '無', empty: '空', close: '關閉' },
  'en-US': { compare: 'Compare versions', swap: 'Swap versions', added: 'Added', removed: 'Removed', missing: 'None', empty: 'Empty', close: 'Close' },
}

export async function checkRevisionComparison(page, locale, sample) {
  const labels = revisionLabels[locale]
  await clickWhenReady(page.locator('.info-card__metadata .form-version__trigger'))
  const modal = page.locator('.form-version-modal:visible')
  const versions = modal.locator('.revision-history__header strong')
  await expect(versions.nth(1), '版本比较样本必须有至少两个发布版本').toBeVisible()
  const newer = (await versions.nth(0).innerText()).trim()
  const older = (await versions.nth(1).innerText()).trim()
  expect(newer).not.toBe(older)
  await clickWhenReady(modal.getByText(labels.compare, { exact: true }))
  const selectors = modal.locator('.revision-history__selector .arco-select')
  const swap = modal.getByRole('button', { name: labels.swap, exact: true })
  await expect(swap).toHaveAttribute('title', labels.swap)
  const exactText = value => new RegExp('^' + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$')
  const changeFor = subject => modal.locator('.revision-diff__change').filter({
    has: page.locator('header > span:not(.revision-diff__path)').filter({ hasText: exactText(subject) }),
  })
  // A question may have several changed properties. The newly added question has exactly one entry.
  const added = changeFor(sample.addedSubject)
  const before = added.locator('.revision-diff__before pre')
  const after = added.locator('.revision-diff__after pre')
  const emptyChanges = changeFor(sample.emptySubject)
  await expect(selectors.nth(0)).toContainText(older + ' ·')
  await expect(selectors.nth(1)).toContainText(newer + ' ·')
  await expect(added).toHaveCount(1)
  await expect(added.locator('header .arco-tag')).toHaveText(labels.added)
  await expect(before, '新增字段的旧值应显示缺失值文案').toHaveText(labels.missing)
  const addedValue = (await after.innerText()).trim()
  expect(addedValue).not.toBe('')
  expect(addedValue).not.toBe(labels.missing)
  expect(addedValue).not.toBe(labels.empty)
  const emptySide = sample.emptySide === 'before' ? 'before' : 'after'
  const oppositeSide = emptySide === 'before' ? 'after' : 'before'
  const valueAt = side => '.revision-diff__' + side + ' pre'
  const emptyChange = emptyChanges.filter({
    has: page.locator(valueAt(emptySide)).filter({ hasText: exactText(labels.empty) }),
  }).first()
  await expect(emptyChange, '已存在但为空的属性应显示空值文案').toBeVisible()
  const changedProperty = await emptyChange.locator('.revision-diff__path').allTextContents()
  const presentValue = await emptyChange.locator(valueAt(oppositeSide)).innerText()
  expect([labels.missing, labels.empty, '']).not.toContain(presentValue)
  await clickWhenReady(swap)
  await expect(selectors.nth(0)).toContainText(newer + ' ·')
  await expect(selectors.nth(1)).toContainText(older + ' ·')
  await expect(added.locator('header .arco-tag')).toHaveText(labels.removed)
  await expect(before).toHaveText(addedValue)
  await expect(after, '互换后缺失值应移至新值一侧').toHaveText(labels.missing)
  const reversedChange = emptyChanges.filter({
    has: page.locator(valueAt(emptySide)).filter({ hasText: exactText(presentValue) }),
  }).filter({ has: page.locator(valueAt(oppositeSide)).filter({ hasText: exactText(labels.empty) }) })
  await expect(reversedChange, '互换后同一属性的空值与非空值应对调').toHaveCount(1)
  expect(await reversedChange.locator('.revision-diff__path').allTextContents()).toEqual(changedProperty)
  await clickWhenReady(modal.getByRole('button', { name: labels.close, exact: true }))
  await expect(modal).toBeHidden()
  return { older, newer, addedSubject: sample.addedSubject, emptySubject: sample.emptySubject }
}
