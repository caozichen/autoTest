// Only known decorative assets are optional. Unknown images (including signed
// attachments), fonts, scripts and styles remain required.
export function isDecorativeResource({ url, method = 'GET', resourceType, failureKind }) {
  if (!['GET', 'HEAD'].includes(method) || ['csp', 'pageerror'].includes(failureKind)) return false
  if (resourceType && !['image', 'other', 'link'].includes(resourceType)) return false
  const asset = URL.parse(url)
  return Boolean(asset && (asset.pathname === '/favicon.ico'
    || (asset.origin === 'https://file.lingxi.com.hk' && asset.pathname === '/custom/ai-assistant.png')))
}

export function classifyResource(entry) {
  if (!entry.ok && !entry.warning && !entry.ignored && isDecorativeResource(entry)) {
    return { ...entry, warning: true, error: '非关键图标加载异常：' + (entry.error || 'HTTP ' + entry.status) }
  }
  return entry
}

// Keep the original signed URL. Only retry failed elements in the current view,
// never navigate or resubmit. All images share a single deadline.
async function checkDetailImages(images, timeoutMs) {
  // Inline and blob sources also need to render. Keep their contents out of reports.
  const sources = await images.evaluateAll(nodes => nodes.map(img => img.currentSrc || img.src))
  const required = [...new Set(sources.filter(url => !isDecorativeResource({ url })))]
  if (!required.length) return []
  return images.evaluateAll(async (nodes, { required, timeoutMs }) => {
    const until = performance.now() + timeoutMs
    return Promise.all(required.map(async url => {
      const targets = nodes.filter(img => (img.currentSrc || img.src) === url)
      const available = () => targets.length && targets.every(img =>
        img.isConnected && (img.currentSrc || img.src) === url && img.complete && img.naturalWidth > 0)
      let retries = 0
      while (!available() && performance.now() < until) {
        if (!targets.length || targets.some(img => !img.isConnected || (img.currentSrc || img.src) !== url)) break
        const failed = targets.filter(img => img.complete && !img.naturalWidth)
        if (failed.length) {
          if (retries >= 2 || !/^https?:/.test(url)) break
          retries++
          for (const img of failed) img.setAttribute('src', img.getAttribute('src'))
        }
        await new Promise(resolve => setTimeout(resolve, 100 * (retries + 1)))
      }
      return { url, retries, loaded: Boolean(available()) }
    }))
  }, { required, timeoutMs })
}

const key = entry => JSON.stringify([entry.phase, entry.pageUrl, entry.url])

// Delay only failed image reports so a DOM retry can resolve them before the
// runner records immutable assertions. A later phase cannot repair this one.
export function createImageChecks() {
  const failures = []
  const checks = new Map()
  return {
    defer(entry) {
      if (entry.resourceType !== 'image' || entry.ok || entry.warning || entry.ignored) return false
      failures.push(entry)
      return true
    },
    async verify(page, images, phase, timeoutMs) {
      const pageUrl = page.url()
      const results = await checkDetailImages(images, timeoutMs)
      for (const { url, retries, loaded } of results) {
        if (!retries && loaded) continue
        const check = { url: /^https?:/.test(url) ? url : pageUrl + '#inline-image',
          phase, pageUrl, loaded, timestamp: new Date().toISOString() }
        if (checks.get(key(check))?.loaded !== false) checks.set(key(check), check)
      }
    },
    flush(report) {
      const observed = new Set()
      for (const entry of failures) {
        const id = key(entry)
        observed.add(id)
        const check = checks.get(id)
        if (check?.loaded && entry.method === 'GET' && entry.timestamp <= check.timestamp && !entry.incomplete
          && !['csp', 'pageerror'].includes(entry.failureKind)
          && (!entry.status || entry.status >= 500 || [408, 429].includes(entry.status)
            || /net::ERR_CONNECTION_|net::ERR_TIMED_OUT/.test(entry.error))) {
          entry.warning = true
          entry.error = '当前详情图片重试后已恢复：' + entry.error
        }
        report(entry)
      }
      for (const [id, check] of checks) {
        if (observed.has(id)) continue
        const { url, phase, pageUrl, timestamp, loaded } = check
        report({ url, phase, pageUrl, timestamp, resourceType: 'image', method: 'GET',
          status: 0, ok: false, warning: loaded, failureKind: 'resource', durationMs: 0,
          error: loaded ? '当前详情图片重试后已恢复' : '离开详情前图片仍未加载或无法解码' })
      }
    },
  }
}
