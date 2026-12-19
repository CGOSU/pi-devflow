import type { ContextEvent, ContextEventResult, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import { activeContextView } from './role-context-active.ts'
import { executingFinalTask, workflowHistoryScope } from './role-context-history.ts'
import { prefixBoundarySignature } from './context-system-messages.ts'
import { pausedContextView } from './role-context-paused.ts'
import { hasCompleteToolPairs, type ContextMessage } from './role-context-protocol.ts'

type RoleView = {
  scope: string
  length: number
  boundary: string
  selected: (number | ContextMessage)[]
}

// Keep only the positions that the last role saw. Always take the actual
// messages from Pi, including any edits or redactions since the last request.
function rememberRoleView(original: ContextMessage[], visible: ContextMessage[], scope: string): RoleView | undefined {
  const positions = new Map(original.map((message, index) => [message, index]))
  const selected = visible.map(message => positions.get(message) ?? message)
  if (selected.some(item => typeof item !== 'number' && !(item.role === 'custom' && item.customType === 'pi-init-prior-tool-observations')))
    return
  return { scope, length: original.length, boundary: prefixBoundarySignature(original, original.length), selected }
}

function extendRoleView(view: RoleView, messages: ContextMessage[]) {
  if (messages.length < view.length || prefixBoundarySignature(messages, view.length) !== view.boundary)
    return
  const history = view.selected.map(item => typeof item === 'number' ? messages[item] : item).concat(messages.slice(view.length))
  if (hasCompleteToolPairs(history))
    return { messages: history }
}

export function createRoleContextView(state: ExtensionRuntimeState) {
  let lastView: RoleView | undefined

  function project(event: ContextEvent, ctx: ExtensionContext, onContinuous?: () => void) {
    if (state.workflowState?.status === 'completed') {
      if (lastView && lastView.scope === workflowHistoryScope(state, state.workflowState)
        && ctx.sessionManager.getSessionId() === state.workflowState.sessionId) {
        const result = extendRoleView(lastView, event.messages)
        if (result)
          return result
      }
      lastView = undefined
      return
    }
    lastView = undefined
    if (state.workflowState?.status === 'paused')
      return pausedContextView(state, event.messages, ctx)
    if (state.roleRecoveryPending || state.roleRecoveryPersistenceFailed)
      return
    const result = activeContextView(state, event, ctx, onContinuous)
    if (!result?.messages)
      return result
    const task = executingFinalTask(state)
    if (task) {
      const scope = workflowHistoryScope(state, task.workflow, task.workflow.recoveryGeneration + 1)
      lastView = rememberRoleView(event.messages, result.messages, scope)
    }
    return result
  }

  function context(event: ContextEvent, ctx: ExtensionContext, onContinuous?: () => void): ContextEventResult | undefined {
    if (!Array.isArray(event.messages)) {
      ctx.ui.notify('请求局部上下文视图无法识别 Pi 消息数组；未修改输入，保留宿主完整上下文。', 'warning')
      return undefined
    }
    if (state.runtimeDisposed)
      return undefined
    const result = project(event, ctx, onContinuous)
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
