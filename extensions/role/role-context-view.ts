import type { ContextEvent, ContextEventResult, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import { activeContextView } from './role-context-active.ts'
import { completedWorkflowBoundary } from './role-context-completed.ts'
import { pausedContextView } from './role-context-paused.ts'

export function createRoleContextView(state: ExtensionRuntimeState, reporting?: (ctx: ExtensionContext) => boolean) {
  function project(event: ContextEvent, ctx: ExtensionContext) {
    if (state.workflowState?.status === 'completed') {
      // Only follow-ups retire completed work. Delivery reuses the last request.
      if (reporting?.(ctx))
        return
      const boundary = completedWorkflowBoundary(state, event.messages, ctx)
      if (!boundary)
        return
      return { messages: event.messages.filter(message => !boundary.omitted.has(message)) }
    }
    if (state.workflowState?.status === 'paused')
      return pausedContextView(state, event.messages, ctx)
    if (!state.roleRecoveryPending && !state.roleRecoveryPersistenceFailed)
      return activeContextView(state, event, ctx)
  }

  function context(event: ContextEvent, ctx: ExtensionContext): ContextEventResult | undefined {
    if (!Array.isArray(event.messages)) {
      ctx.ui.notify('请求局部上下文视图无法识别 Pi 消息数组；未修改输入，保留宿主完整上下文。', 'warning')
      return undefined
    }
    if (state.runtimeDisposed)
      return undefined
    const result = project(event, ctx)
    try {
      state.traceHandoff?.(ctx, 'context.view.observed', { inputMessages: event.messages.length, outputMessages: result?.messages?.length ?? event.messages.length, changed: result?.messages !== undefined && result.messages !== event.messages })
    }
    catch { /* Observability must not change the projected request. */ }
    return result
  }

  return { context }
}

export type RoleContextView = ReturnType<typeof createRoleContextView>

export { ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE } from './role-context-protocol.ts'
