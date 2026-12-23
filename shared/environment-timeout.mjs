// Always pass the unscaled configuration. Explicit HK deadlines are already final.
export function environmentTimeoutMs(standardMs, environmentCode, hongKongMs) {
  if (!/hk/i.test(environmentCode ?? '')) return standardMs
  return hongKongMs ?? Math.ceil(standardMs * 1.5)
}
