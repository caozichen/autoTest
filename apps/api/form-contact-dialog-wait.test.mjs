import { CONTACT_DIALOG_TEXT, CONTACT_IGNORE, CONTACT_UPDATE_TITLE } from '../../scripts/support/contact-collection-copy.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { launchGoogleChrome } from '../../scripts/support/google-chrome.mjs'
import { chooseContactCollectionInDesigner } from '../../scripts/form-all-fields-publish.ui.spec.mjs'

const fields = ['username', 'mobile', 'email'].map(type =>
  `<div class="form-field" data-component-type="${type}" data-container-path="">${type}</div>`,
).join('')

async function withPage(t, options) {
  const browser = await launchGoogleChrome()
  t.after(() => browser.close())
  return browser.newPage(options)
}

test('uses the released HK confirmation and warns on the historical spelling', async t => {
  const page = await withPage(t, { locale: 'zh-HK' })
  for (const text of ['確定', '確認']) {
    await page.setContent(fields + '<button>確定</button><div role="dialog"><h2>聯絡人資訊更新確認</h2>'
      + '<label>忽略，不更新</label><button>返回</button><button data-confirm>' + text + '</button></div>')
    await page.locator('[data-confirm]').evaluate(button => {
      button.onclick = () => button.closest('[role="dialog"]').remove()
    })
    const warnings = []
    await chooseContactCollectionInDesigner(page, (level, message, detail) => {
      if (level === 'warning') warnings.push(detail)
    }, 10_000)
    assert.deepEqual(warnings, text === '確定' ? [] : [{
      label: '联系人信息更新确认按钮', locale: 'zh-HK', expected: '確定', actual: '確認',
    }])
  }
})

test('refuses to click an ambiguous HK confirmation inside the replacement dialog', async t => {
  const page = await withPage(t, { locale: 'zh-HK' })
  await page.setContent(fields + '<div role="dialog"><h2>聯絡人資訊替換確認</h2>'
    + '<label>忽略，不替換</label><button>確認</button><button>確定</button></div>')
  await page.evaluate(() => document.addEventListener('click', ({ target }) => {
    if (target.matches('button')) document.body.dataset.clicked = 'yes'
  }))
  await assert.rejects(chooseContactCollectionInDesigner(page, () => {}, 6_000), /strict mode|resolved to 2 elements/i)
  assert.equal(await page.locator('body').getAttribute('data-clicked'), null)
})

test('waits for delayed replacement dialog even when preset fields have already rendered', async t => {
  const page = await withPage(t)
  await page.setContent(fields + '<div role="dialog"><h2>是否收录联系人</h2><button>确认收录到联系人</button></div>')
  await page.evaluate(() => {
    document.querySelector('button').onclick = () => {
      document.querySelector('[role="dialog"]').remove()
      setTimeout(() => {
        const dialog = document.createElement('div')
        dialog.setAttribute('role', 'dialog')
        dialog.innerHTML = '<h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button>'
        document.body.append(dialog)
        dialog.querySelector('button').onclick = () => {
          document.body.dataset.confirmed = 'yes'
          setTimeout(() => dialog.remove(), 1200)
        }
      }, 6500)
    }
  })
  await chooseContactCollectionInDesigner(page, () => {})
  assert.equal(await page.locator('body').getAttribute('data-confirmed'), 'yes')
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('handles arriving directly at replacement confirmation after a loading gap', async t => {
  const page = await withPage(t)
  await page.setContent(fields)
  await page.evaluate(() => {
    setTimeout(() => {
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      dialog.innerHTML = '<h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button>'
      document.body.append(dialog)
      dialog.querySelector('button').onclick = () => dialog.remove()
    }, 1500)
  })
  await chooseContactCollectionInDesigner(page, () => {})
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('does not treat existing fields as success if final confirmation never loads', async t => {
  const page = await withPage(t)
  await page.setContent(fields)
  await assert.rejects(chooseContactCollectionInDesigner(page, () => {}, 250), /Timeout/)
})

test('waits for loading mask and late dialog handlers before clicking confirmation', async t => {
  const page = await withPage(t)
  await page.setContent(fields + '<div class="arco-spin-mask">加载中</div><div role="dialog"><h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button></div>')
  await page.evaluate(() => {
    window.earlyClicks = 0
    document.querySelector('button').onclick = () => window.earlyClicks++
    setTimeout(() => {
      document.querySelector('.arco-spin-mask').remove()
      document.querySelector('button').onclick = () => {
        document.body.dataset.saved = 'yes'
        setTimeout(() => document.querySelector('[role="dialog"]').remove(), 500)
      }
    }, 1800)
  })
  await chooseContactCollectionInDesigner(page, () => {})
  assert.equal(await page.evaluate(() => window.earlyClicks), 0)
  assert.equal(await page.locator('body').getAttribute('data-saved'), 'yes')
})

test('re-evaluates dialog content that is replaced while the page is loading', async t => {
  const page = await withPage(t)
  await page.setContent(fields + '<div role="dialog"><h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button></div>')
  await page.evaluate(() => {
    window.earlyClicks = 0
    document.querySelector('button').onclick = () => window.earlyClicks++
    setTimeout(() => {
      document.querySelector('[role="dialog"]').innerHTML = '<h2>是否收录联系人</h2><button>确认收录到联系人</button>'
      document.querySelector('button').onclick = () => {
        document.querySelector('[role="dialog"]').innerHTML = '<h2>联系人信息更新确认</h2><label>忽略，不更新</label><button>确定</button>'
        document.querySelector('button').onclick = () => document.querySelector('[role="dialog"]').remove()
      }
    }, 350)
  })
  await chooseContactCollectionInDesigner(page, () => {})
  assert.equal(await page.evaluate(() => window.earlyClicks), 0)
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('联系人更新确认支持简繁英及旧版文案，忽略策略不匹配更新选项', () => {
  for (const [title, option] of [
    ['联系人信息更新确认', '忽略，不更新'],
    ['聯絡人資訊更新確認', '忽略，不更新'],
    ['Confirm contact information update', 'Ignore; do not update'],
    ['联系人信息替换确认', '忽略，不替换'],
    ['聯絡人資訊替換確認', '忽略，不替換'],
    ['Confirm contact information replacement', 'Ignore; do not replace'],
  ]) {
    assert.match(title, CONTACT_DIALOG_TEXT)
    assert.match(title, CONTACT_UPDATE_TITLE)
    assert.match(option, CONTACT_IGNORE)
  }
  assert.doesNotMatch('更新现有信息并记录变更', CONTACT_IGNORE)
})
