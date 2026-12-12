import type { ContextEvent, ContextEventResult, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import { activeContextView } from './role-context-active.ts'
import { completedWorkflowBoundary } from './role-context-completed.ts'
import { pausedContextView } from './role-context-paused.ts'

export function createRoleContextView(state: ExtensionRuntimeState) {
  // Pi shares one context across the hooks of a single request. Never cache the conversation.
  const verified = new WeakMap<ExtensionContext, string>()

  function project(event: ContextEvent, ctx: ExtensionContext) {
    if (state.workflowState?.status === 'completed') {
      const boundary = completedWorkflowBoundary(state, event.messages, ctx)
      if (!boundary)
        return
      const messages = event.messages.filter(message => !boundary.omitted.has(message))
      if (!state.roleRecoveryPending)
        verified.set(ctx, boundary.toolCallId)
      return { messages }
    }
    if (state.workflowState?.status === 'paused')
      return pausedContextView(state, event.messages, ctx)
    if (!state.roleRecoveryPending && !state.roleRecoveryPersistenceFailed)
      return activeContextView(state, event, ctx)
  }

  function context(event: ContextEvent, ctx: ExtensionContext): ContextEventResult | undefined {
    verified.delete(ctx)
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

  function isCompletedView(ctx: ExtensionContext, toolCallId: string) {
    return verified.get(ctx) === toolCallId
  }

  return { context, isCompletedView }
}

export type RoleContextView = ReturnType<typeof createRoleContextView>

export { ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE } from './role-context-protocol.ts'
