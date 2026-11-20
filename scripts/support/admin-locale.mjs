export function resolveAdminLocale(variables = {}) {
  const value = String(variables.ADMIN_LOCALE ?? 'zh-CN').trim().replace('_', '-')
  if (/^zh-cn$/i.test(value)) return 'zh-CN'
  if (/^zh-hk$/i.test(value)) return 'zh-HK'
  if (/^en-us$/i.test(value)) return 'en-US'
  throw new Error('ADMIN_LOCALE 仅支持 zh-CN、zh-HK 或 en-US')
}

export async function warnFixedCopy(page, logger, label, actual, translations) {
  const locale = await page.evaluate(() => {
    try { return localStorage.getItem('arco-locale') || navigator.language }
    catch (error) {
      if (error.name !== 'SecurityError') throw error
      return navigator.language
    }
  })
  // The admin UI falls back to simplified Chinese without a supported locale.
  const language = Object.keys(translations).find(key => key.toLowerCase() === locale?.replace('_', '-').toLowerCase()) ?? 'zh-CN'
  const expected = translations[language]
  const text = String(actual ?? '').trim().replace(/\s+/g, ' ')
  if (text !== expected) logger('warning', `固定文案不符：${label}（${language}），期望「${expected}」，实际「${text}」`,
    { label, locale: language, expected, actual: text })
}
