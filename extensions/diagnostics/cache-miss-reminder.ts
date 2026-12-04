import { isRecord as record } from '../../src/value-guards.ts'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getSessionEntries } from '../session/session-entries.ts'
import { isWorkflowUnfinished, onEvents, type RuntimeStateView } from '../runtime-state.ts'

export const CACHE_MISS_NOTICE = 'pi-init-cache-miss-reminder'
export const CACHE_MISS_TOTAL = 'pi-init-cache-miss-total'
export const CACHE_MISS_THRESHOLD_USD = 0.50
type Result<T> = { ok: true, value: T } | { ok: false, code: string, message: string }
type Sample = { prompt: number, read: number, paidRate: number, readRate: number, reportedCache: boolean }
export type RequestHistory = { handoffId?: string, retained: number[] }
function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Uses observed usage prices, not account billing. Missing prices must never become zero-price guesses. */
export function cacheMissSample(message: AssistantMessage, ctx: ExtensionContext): Result<Sample> {
  const usage = message.usage
  if (!record(usage) || !record(usage.cost)) {
    return { ok: false, code: 'MISSING', message: '缺少用量或成本明细' }
  }
  const { input, cacheRead, cacheWrite, cost } = usage
  if (
    !isNonnegativeNumber(input)
    || !Number.isSafeInteger(input)
    || !isNonnegativeNumber(cacheRead)
    || !Number.isSafeInteger(cacheRead)
    || !isNonnegativeNumber(cacheWrite)
    || !Number.isSafeInteger(cacheWrite)
  ) {
    return { ok: false, code: 'COUNTS', message: 'token计数缺失或无效' }
  }
  if (
    !isNonnegativeNumber(cost.input)
    || !isNonnegativeNumber(cost.cacheWrite)
    || !isNonnegativeNumber(cost.cacheRead)
  ) {
    return { ok: false, code: 'PRICES', message: '成本明细缺失或无效' }
  }
  const prompt = input + cacheRead + cacheWrite
  if (!Number.isSafeInteger(prompt) || prompt <= 0) {
    return { ok: false, code: 'PROMPT', message: '输入规模无效' }
  }
  const model
    = ctx.model?.provider === message.provider && ctx.model?.id === message.model
      ? ctx.model
      : undefined
  const listedRate = model?.cost?.cacheRead
  const readRate
    = cacheRead > 0
      ? cost.cacheRead / cacheRead
      : isNonnegativeNumber(listedRate)
        ? listedRate / 1_000_000
        : undefined
  if (!isNonnegativeNumber(readRate)) {
    return { ok: false, code: 'READ_PRICE', message: '缓存读取价格不可确认' }
  }
  const paid = input + cacheWrite
  const paidRate = paid > 0 ? (cost.input + cost.cacheWrite) / paid : 0
  if (!Number.isFinite(paidRate)) {
    return { ok: false, code: 'PRICES', message: '输入价格溢出' }
  }
  return {
    ok: true,
    value: {
      prompt,
      read: cacheRead,
      paidRate,
      readRate,
      reportedCache: cacheRead + cacheWrite > 0,
    },
  }
}

export function createCacheMissReminder(
  pi: ExtensionAPI,
  setCount: (ctx: ExtensionContext, count: number | undefined, totalUsd?: number) => void,
  state: Pick<RuntimeStateView, 'workflowState'>,
) {
  let sessionId: string | undefined
  let previous: (Sample & { provider: string, model: string, history?: RequestHistory }) | undefined
  let suppressed = false
  let count = 0
  let totalUsd = 0
  function publish(ctx: ExtensionContext) {
    setCount(ctx, count > 0 ? count : undefined, totalUsd > 0 ? totalUsd : undefined)
  }
  function restore(ctx: ExtensionContext) {
    sessionId = ctx.sessionManager.getSessionId()
    previous = undefined
    const entries = getSessionEntries(ctx)
    const entry = entries.findLast(e => e.type === 'custom' && e.customType === CACHE_MISS_NOTICE && record(e.data) && e.data.sessionId === sessionId)
    // Each qualified total entry is one successfully persisted event, not one delivered notice.
    const totals = entries.filter(e => e.type === 'custom' && e.customType === CACHE_MISS_TOTAL && record(e.data)
      && e.data.sessionId === sessionId && e.data.thresholdUsd === CACHE_MISS_THRESHOLD_USD
      && typeof e.data.totalUsd === 'number' && Number.isFinite(e.data.totalUsd) && e.data.totalUsd > CACHE_MISS_THRESHOLD_USD)
    const total = totals.at(-1)
    totalUsd = total?.type === 'custom' && record(total.data) ? total.data.totalUsd as number : 0
    suppressed = entry?.type === 'custom'
    count = totals.length
    publish(ctx)
  }
  function observe(ctx: ExtensionContext, message: AssistantMessage, history?: RequestHistory) {
    if (sessionId !== ctx.sessionManager.getSessionId())
      restore(ctx)
    const sample = ['stop', 'toolUse', 'length'].includes(message.stopReason) ? cacheMissSample(message, ctx) : undefined
    if (!sample?.ok) {
      previous = undefined
      return
    }
    const prior = previous
    sample.value.reportedCache ||= prior?.reportedCache ?? false
    previous = { ...sample.value, provider: message.provider, model: message.model, history }
    if (!prior || !ctx.hasUI || !ctx.isProjectTrusted() || (!prior.reportedCache && !sample.value.reportedCache))
      return
    // After a handoff replaces history, prompt sizes no longer estimate the shared prefix.
    if (history?.handoffId && prior.history && prior.history.handoffId !== history.handoffId
      && prior.provider === message.provider && prior.model === message.model
      && prior.history.retained.some((position, index) => position !== history.retained[index]))
      return
    const missed = Math.min(prior.prompt, sample.value.prompt) - sample.value.read
    const extra = missed * Math.max(0, sample.value.paidRate - sample.value.readRate)
    if (missed <= 1024 || !Number.isFinite(extra) || extra <= CACHE_MISS_THRESHOLD_USD || !Number.isFinite(totalUsd + extra))
      return
    try {
      pi.appendEntry(CACHE_MISS_TOTAL, { sessionId, totalUsd: totalUsd + extra, thresholdUsd: CACHE_MISS_THRESHOLD_USD })
    }
    catch {
      return
    }
    totalUsd += extra
    count++
    publish(ctx)
    if (suppressed)
      return
    // Persist suppression first. An interrupted notification must not be replayed after reload.
    const data = { sessionId, thresholdUsd: CACHE_MISS_THRESHOLD_USD }
    try {
      pi.appendEntry(CACHE_MISS_NOTICE, { ...data, phase: 'notifying' })
    }
    catch {
      return
    }
    suppressed = true
    try {
      const workflow = state.workflowState
      const advice = isWorkflowUnfinished(workflow) && workflow.sessionId === sessionId
        ? '如需交接未结束的工作流，请让当前执行角色准备交接。至少完成一项交付、无活动任务且当前回合结束后，运行 /devflow fresh 核验交接条件并预览确认。'
        : '如需交接，请在当前执行结束后让执行角色用 session_handoff 准备短交接，再运行 /devflow fresh 预览确认。'
      ctx.ui.notify(`Miss 估算额外成本约 $${extra.toFixed(2)}，本会话累计约 $${totalUsd.toFixed(2)}（非账单金额）。${advice}本提醒每会话最多一次，不会自动准备、切换或暂停任务。`, 'warning')
    }
    catch {
      return
    }
    try {
      pi.appendEntry(CACHE_MISS_NOTICE, { ...data, phase: 'sent' })
    }
    catch { /* The persisted notifying marker still prevents duplicate notices; event count is unaffected. */ }
  }
  onEvents(pi, ['session_start', 'session_tree'], (_event, ctx) => restore(ctx))
  pi.on('session_compact', (_event, ctx) => {
    previous = undefined
    publish(ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    previous = undefined
    setCount(ctx, undefined)
  })
  return { observe }
}
