import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { onLifecycleReset, type RuntimeStateView } from '../runtime-state.ts'
import { prefixBoundarySignature } from './context-system-messages.ts'
import { ROLE_RECOVERY_MESSAGE_TYPE } from './role-recovery.ts'

type Messages = ContextWithSystemEvent['messages']
type Notice = { index: number, message: Extract<Messages[number], { role: 'custom' }> }

/** Keep request-local notices at their original positions without retaining the conversation itself. */
export function createRoleRecoveryHistory(pi: Pick<ExtensionAPI, 'on'>, state: RuntimeStateView) {
  let history: { scope: string, boundary: string, gate: Notice, confirmation?: Notice } | undefined
  onLifecycleReset(pi, () => {
    history = undefined
  }, { compact: true, branchMove: 'changed-or-undefined' })

  return (messages: Messages, ctx: ExtensionContext): Messages => {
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
    const scope = JSON.stringify([sessionId, state.roleContextGeneration, workflow?.workflowId, workflow?.currentTaskId, workflow?.handoff?.handoffId])
    if (state.roleRecoveryPending) {
      const gate = messages.at(-1)
      const index = messages.length - 1
      history = index > 0 && gate?.role === 'custom' && gate.customType === ROLE_RECOVERY_MESSAGE_TYPE
        ? { scope, boundary: prefixBoundarySignature(messages, index), gate: { index, message: gate } }
        : undefined
      return messages
    }

    const last = history?.confirmation ?? history?.gate
    if (!history || history.scope !== scope || !last || last.index > messages.length
      || state.roleRecoveryPersistenceFailed || (!history.confirmation && state.activeRole?.role !== 'architect')
      || prefixBoundarySignature(messages, last.index) !== history.boundary) {
      history = undefined
      return messages
    }
    // Anchor the acknowledgement after the handoff, before any subsequent architect response.
    if (!history.confirmation) {
      history.confirmation = {
        index: messages.length,
        message: {
          role: 'custom',
          customType: 'pi-init-role-recovery-confirmed',
          display: false,
          content: '职责已确认：architect。此前的职责恢复提示已处理；继续遵循当前工作流状态和工具权限。',
          timestamp: messages.at(-1)?.timestamp ?? 0,
        },
      }
      history.boundary = prefixBoundarySignature(messages, messages.length)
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
