import { AsyncLocalStorage } from 'node:async_hooks'
import { expect as baseExpect } from '@playwright/test'
import { environmentTimeoutMs } from '../../shared/environment-timeout.mjs'

const timeouts = new AsyncLocalStorage()
export function withEnvironmentTimeouts(environmentCode, action) {
  return timeouts.run(environmentCode, action)
}
export function scaleTimeout(standardMs, { hongKongMs } = {}) {
  return environmentTimeoutMs(standardMs, timeouts.getStore(), hongKongMs)
}
// Configure per invocation: concurrent environments must never share mutable defaults.
export const expect = new Proxy(baseExpect, {
  apply(target, thisArg, args) {
    return Reflect.apply(target.configure({ timeout: scaleTimeout(5000) }), thisArg, args)
  },
  get(target, property) {
    const configured = target.configure({ timeout: scaleTimeout(5000) })
    const value = Reflect.get(configured, property)
    return typeof value === 'function' ? value.bind(configured) : value
  },
})
