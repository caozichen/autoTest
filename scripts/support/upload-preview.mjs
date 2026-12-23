import { setTimeout as delay } from 'node:timers/promises'
import { expect } from './recorded-expect.mjs'

// 失败时页面可能已经移除 img。用上传回执或签名地址中的原文件名关联本次失败。
export function observeUploadPreview(page, fileName) {
  const failures = new Map()
  const paths = new Set()
  function failed(request, reason) {
    if (request.resourceType() !== 'image') return
    const url = new URL(request.url())
    const disposition = url.searchParams.get('response-content-disposition') ?? ''
    const name = /(?:^|;)\s*filename="?([^";]+)/i.exec(disposition)?.[1]
    if (name === fileName || url.pathname.endsWith(`/${encodeURIComponent(fileName)}`)) paths.add(url.pathname)
    failures.set(url.pathname, reason)
  }
  function requestFailed(request) {
    failed(request, request.failure()?.errorText || '图片网络请求失败')
  }
  function responseReceived(response) {
    if (response.status() >= 400) failed(response.request(), `HTTP ${response.status()}`)
    if (new URL(response.url()).pathname.endsWith('/browser-upload/complete')) {
      void response.json().then(({ data }) => {
        if (data?.original_name === fileName && data.path) paths.add('/' + data.path.replace(/^\//, ''))
      }).catch(() => {}) // 非 JSON 回执仍由原始网络观察器检查。
    }
  }
  page.on('requestfailed', requestFailed)
  page.on('response', responseReceived)
  return {
    error(src) {
      if (src && URL.canParse(src)) paths.add(new URL(src).pathname)
      for (const path of paths) if (failures.has(path)) return failures.get(path)
    },
    close() {
      page.off('requestfailed', requestFailed)
      page.off('response', responseReceived)
    },
  }
}

const checks = ['图片上传完成后应显示一个缩略图', '图片上传缩略图应可见', '图片上传结果应保留原文件名', '图片上传结果应包含可访问地址']

export async function checkUploadPreview(images, fileName, observer, logger, timeoutMs, progressMs = 10_000) {
  const start = performance.now()
  let nextLog = progressMs
  let state, error, elapsed
  // 共享一次等待，不留下后台运行的 Playwright 断言。
  while (true) {
    state = await images.evaluateAll(nodes => {
      const img = nodes[0]
      return { count: nodes.length, alt: img?.getAttribute('alt'), src: img?.getAttribute('src'), url: img?.currentSrc || img?.src }
    })
    state.visible = state.count === 1 && await images.first().isVisible()
    error = observer.error(state.url)
    elapsed = Math.round(performance.now() - start)
    const pending = [state.count !== 1, !state.visible, state.alt !== fileName, !state.src?.trim()].indexOf(true)
    if (error || pending < 0 || elapsed >= timeoutMs) break
    if (elapsed >= nextLog) {
      logger('info', `${checks[pending]}，已等待 ${elapsed}ms，剩余 ${timeoutMs - elapsed}ms`)
      nextLog = elapsed + progressMs
    }
    await delay(Math.min(200, timeoutMs - elapsed))
  }
  if (error || state.count !== 1) {
    const reason = error || `等待超时，实际有 ${state.count} 个缩略图`
    const message = `${checks[0]}（${reason}，已等待 ${elapsed}ms）`
    logger('warning', message)
    for (const name of checks.slice(1)) logger('warning', `${name}：前置条件失败，跳过检查`, { reason })
    expect(error ?? state.count, message).toBe(1)
    return
  }
  expect(state.count, checks[0]).toBe(1)
  expect(state.visible, checks[1]).toBe(true)
  expect(state.alt, checks[2]).toBe(fileName)
  expect(state.src ?? '', checks[3]).toMatch(/\S+/)
}
