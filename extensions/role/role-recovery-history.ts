import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isDeepStrictEqual } from 'node:util'
import { isExecutionBlockedState, onLifecycleReset, type RuntimeStateView } from '../runtime-state.ts'
import { prefixBoundarySignature } from './context-system-messages.ts'
import { executingFinalTask, workflowHistoryScope } from './role-context-history.ts'
import { ROLE_RECOVERY_MESSAGE_TYPE } from './role-recovery.ts'

type Messages = ContextWithSystemEvent['messages']
type Notice = { index: number, message: Extract<Messages[number], { role: 'custom' }> }
type RecoveryHistory = {
  scope: string
  origin: string
  boundary: string
  gate: Notice
  confirmation?: Notice
  completion?: string
}

export const RECOVERY_CONFIRMATION_TYPE = 'pi-init-role-recovery-confirmed'

/** Keep request-local notices at their original positions without retaining the conversation itself. */
export function createRoleRecoveryHistory(pi: Pick<ExtensionAPI, 'on'>, state: RuntimeStateView) {
  let history: RecoveryHistory | undefined
  onLifecycleReset(pi, () => {
    history = undefined
  }, { compact: true, modelSelect: true, branchMove: 'changed-or-undefined' })

  return (messages: Messages, ctx: ExtensionContext, continuous: boolean): Messages => {
    if (!history && !state.roleRecoveryPending)
      return messages
    let sessionId
    try {
      sessionId = ctx.sessionManager?.getSessionId?.()
    }
    catch { /* A missing session identity must not suppress the live recovery instructions. */ }
    if (!sessionId) {
      history = undefined
      return messages
    }
    const workflow = state.workflowState
    const scope = JSON.stringify([sessionId, state.roleContextGeneration, ctx.model?.provider, ctx.model?.id])
    const origin = JSON.stringify([workflow?.workflowId, workflow?.currentTaskId, workflow?.handoff?.handoffId, workflow?.planVersion, workflow?.recoveryGeneration])
    if (state.roleRecoveryPending) {
      const gate = messages.at(-1)
      const index = messages.length - 1
      history = index > 0 && gate?.role === 'custom' && gate.customType === ROLE_RECOVERY_MESSAGE_TYPE
        ? { scope, origin, boundary: prefixBoundarySignature(messages, index), gate: { index, message: gate } }
        : undefined
      return messages
    }

    // A different task can only inherit a pair already confirmed at its
    // original boundary. Recheck that continuity on every new projection.
    const completed = workflow?.status === 'completed' && history?.completion === workflowHistoryScope(state, workflow)
    if (!history || history.scope !== scope || isExecutionBlockedState(state)
      || (history.origin !== origin && (!history.confirmation || (!continuous && !completed)))
      || (!history.confirmation && state.activeRole?.role !== 'architect')) {
      history = undefined
      return messages
    }
    // A second pass over an already projected request must not consume the pair.
    if (history.confirmation && isDeepStrictEqual(messages[history.gate.index], history.gate.message)
      && isDeepStrictEqual(messages[history.confirmation.index + 1], history.confirmation.message))
      return messages
    const last = history.confirmation ?? history.gate
    if (last.index > messages.length || prefixBoundarySignature(messages, last.index) !== history.boundary) {
      history = undefined
      return messages
    }
    // Anchor the acknowledgement after the handoff, before any subsequent architect response.
    if (!history.confirmation) {
      history.confirmation = {
        index: messages.length,
        message: {
          role: 'custom',
          customType: RECOVERY_CONFIRMATION_TYPE,
          display: false,
          content: '职责已确认：architect。此前的职责恢复提示已处理；继续遵循当前工作流状态和工具权限。',
          timestamp: messages.at(-1)?.timestamp ?? 0,
        },
      }
      history.boundary = prefixBoundarySignature(messages, messages.length)
    }
    // Follow-ups can retain this verified final task only through its normal
    // completion, which advances the recovery generation exactly once.
    if (continuous) {
      const final = executingFinalTask(state, sessionId)
      history.completion = final && workflowHistoryScope(state, final.workflow, final.workflow.recoveryGeneration + 1)
    }
    const { gate, confirmation } = history
    return [
      ...messages.slice(0, gate.index),
      gate.message,
      ...messages.slice(gate.index, confirmation.index),
      confirmation.message,
      ...messages.slice(confirmation.index),
    ]
  }
}
