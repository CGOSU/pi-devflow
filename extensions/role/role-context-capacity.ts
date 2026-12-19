import { calculateContextTokens, estimateTokens, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import { physicalContextWindow } from './role-context-history.ts'

type CapacityModel = { provider: string, id: string, api?: string, contextWindow?: number }

type CapacityUsage = ReturnType<ExtensionContext['getContextUsage']>

// Use the same host observation as the footer; never tokenize serialized messages.
export function evaluateContextCapacity(usage: CapacityUsage, model: CapacityModel | undefined) {
  const window = physicalContextWindow(model)
  const reportedPercent = usage?.percent
  const percent = window !== null && usage?.contextWindow === window
    && typeof reportedPercent === 'number' && Number.isFinite(reportedPercent) && reportedPercent >= 0
    ? reportedPercent
    : null
  return {
    model: model ? `${model.provider}/${model.id}` : null,
    contextWindow: window,
    percent,
    method: 'host-getContextUsage',
    hardLimit: 'unknown',
    status: percent === null
      ? 'unknown'
      : percent > 100 ? 'estimated-overflow' : percent >= 70 ? 'soft-pressure' : 'below-soft-threshold-estimate',
    reason: model?.api === 'pi-virtual'
      ? 'next-physical-route-unknown'
      : window === null
        ? 'model-window-unknown'
        : usage && usage.contextWindow !== window ? 'usage-window-mismatch' : percent === null ? 'host-usage-unavailable' : 'host-context-usage',
  }
}

// A short delivery view can understate the history restored on the next run.
// Past usage is a pressure signal, never a reason to compact or skip a gate.
export function registerRecoveryEstimate(pi: ExtensionAPI, state: ExtensionRuntimeState) {
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (state.runtimeDisposed || !state.roleRecoveryPending)
      return
    try {
      const window = physicalContextWindow(ctx.model)
      if (!window)
        return
      const reset = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'compaction' || entry.type === 'context_edit')
      const since = reset ? Date.parse(reset.timestamp) : -Infinity
      let projectedTokens = 0
      for (const message of messages) {
        projectedTokens += estimateTokens(message)
        if (message.role === 'assistant' && message.usage && message.model === ctx.model?.id
          && message.provider === ctx.model.provider && (!reset || message.timestamp > since)
          && message.stopReason !== 'aborted' && message.stopReason !== 'error') {
          const measured = calculateContextTokens(message.usage)
          if (Number.isFinite(measured))
            projectedTokens = Math.max(projectedTokens, measured)
        }
      }
      if (!Number.isFinite(projectedTokens))
        return
      let usage: CapacityUsage
      try {
        usage = ctx.getContextUsage()
      }
      catch { /* Recovery can precede the first usable host measurement. */ }
      const hostTokens = usage?.contextWindow === window && Number.isFinite(usage.tokens) ? usage.tokens : null
      if (projectedTokens >= window * 0.7 && (hostTokens === null || projectedTokens > hostTokens))
        ctx.ui.setStatus('pi-init-capacity', `恢复容量估算 ${projectedTokens} / ${window} · Pi ${hostTokens ?? '未知'}`)
      state.traceHandoff?.(ctx, 'context.recovery-estimate', { hostTokens, projectedTokens, contextWindow: window })
    }
    catch { /* An optional local estimate must never interrupt recovery. */ }
  })
}

// Only the current hook observation is retained; never retain the transcript.
const boundaryHints = new WeakMap<ExtensionRuntimeState, (ctx: ExtensionContext) => void>()
export function showCapacityHandoffHint(ctx: ExtensionContext, state: ExtensionRuntimeState) {
  boundaryHints.get(state)?.(ctx)
}

export function registerContextCapacity(pi: ExtensionAPI, state: ExtensionRuntimeState) {
  let identity = ''
  let notified = false
  let pressured = false
  const key = (ctx: ExtensionContext, model = ctx.model) => JSON.stringify([
    ctx.sessionManager.getSessionId(),
    model?.provider,
    model?.id,
    model?.api,
    model?.contextWindow,
  ])
  boundaryHints.set(state, (ctx) => {
    if (!state.runtimeDisposed && pressured && identity === key(ctx)) {
      try {
        ctx.ui.setStatus('pi-init-capacity', '容量估算偏高；手动交接入口：/devflow workflow fresh（仅在安全交接条件仍满足时可用，确认后创建新会话）。队列不会自动暂停；开始下一任务后须重新满足交接条件。')
      }
      catch { /* A hint cannot block scheduling. */ }
    }
  })
  function observe(ctx: ExtensionContext, readUsage: boolean, stage: string, model = ctx.model) {
    if (state.runtimeDisposed)
      return
    let usage: CapacityUsage
    try {
      if (readUsage)
        usage = ctx.getContextUsage()
    }
    catch { /* Unavailable is not zero. */ }
    const capacity = evaluateContextCapacity(usage, model)
    const nextIdentity = key(ctx, model)
    if (identity !== nextIdentity) {
      identity = nextIdentity
      notified = false
    }
    pressured = capacity.status === 'soft-pressure' || capacity.status === 'estimated-overflow'
    const workflow = state.workflowState?.sessionId === ctx.sessionManager.getSessionId()
      && state.workflowState.status !== 'completed' && state.workflowState.status !== 'cancelled'
    try {
      state.traceHandoff?.(ctx, 'context.capacity', { ...capacity, stage, scope: workflow ? 'workflow' : 'ordinary' })
    }
    catch { /* Trace availability must not suppress the reminder. */ }
    try {
      ctx.ui.setStatus('pi-init-capacity', pressured && capacity.percent !== null
        ? `容量：${capacity.percent.toFixed(1)}% · ${capacity.status === 'estimated-overflow' ? '超出窗口' : '压力偏高'}`
        : undefined)
      if (pressured && !notified) {
        ctx.ui.notify('宿主上下文用量已达70%软提醒线（与状态栏同源），不代表请求一定超限。'
          + (workflow
            ? '当前任务继续；先保存必要进度，仅在完成交付物且满足安全交接条件时手动换会话。本提醒不授权恢复或重放。'
            : '先保存目标、约束、完成情况和未完成事项，待当前执行结束后可手动 /new；新会话不会自动继承任务进度或全部历史。'), 'info')
        notified = true
      }
    }
    catch { /* Diagnostics must not block, mutate, or retry a request. */ }
  }
  pi.on('context_with_system', (_event, ctx) => {
    observe(ctx, true, 'context-with-system-observed')
  })
  pi.on('agent_settled', (_event, ctx) => {
    observe(ctx, true, 'agent-settled')
  })
  // Transition callbacks may still expose old-model/pre-compaction usage.
  pi.on('model_select', (event, ctx) => {
    observe(ctx, false, 'model-selection-preflight', event.model)
  })
  pi.on('session_compact', (_event, ctx) => {
    notified = false
    observe(ctx, false, 'post-compaction')
  })
  pi.on('session_start', (_event, ctx) => {
    notified = false
    observe(ctx, false, 'session-start')
  })
}
