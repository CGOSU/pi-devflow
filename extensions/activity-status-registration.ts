import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { createCacheStatus } from './diagnostics/cache-status.ts'
import { registerActivityStatus } from './activity-status.ts'
import { registerActivityLifecycle } from './activity-lifecycle.ts'
import { registerSessionWorkTime } from './session/session-work-time-runtime.ts'
import type { RuntimeStateView } from './runtime-state.ts'

export function registerActivityStatusSources(pi: ExtensionAPI, state: RuntimeStateView) {
  const activityStatus = registerActivityStatus(pi)
  const observeHistory = createCacheStatus(pi, activityStatus, state)
  registerActivityLifecycle(pi, activityStatus)
  registerSessionWorkTime(pi, activityStatus)
  return { activityStatus, observeHistory }
}
