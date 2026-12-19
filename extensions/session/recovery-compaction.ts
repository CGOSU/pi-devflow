import { calculateContextTokens, DEFAULT_COMPACTION_SETTINGS, shouldCompact, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent'
import type { RuntimeStateView } from '../runtime-state.ts'
import { completedWorkflowBoundary } from '../role/role-context-completed.ts'
import { physicalContextWindow } from '../role/role-context-history.ts'
import { isRecord } from '../role/role-context-protocol.ts'
import { ROLE_RECOVERY_ENTRY_TYPE } from '../role/role-recovery.ts'

function eligible(state: RuntimeStateView, ctx: ExtensionContext) {
  return state.roleRecoveryPending && state.workflowState?.status === 'completed'
    && !state.runtimeDisposed && !state.userStopRequested && !state.roleRecoveryPersistenceFailed
    && !state.agentRunActive && !state.internalContinuationPending && !state.workflowDispatchInFlight
    && !state.workflowRestoreError && !state.pendingWorkflowRecovery && ctx.isProjectTrusted() && !ctx.hasPendingMessages()
}

// Pi can anchor on the small report-only answer even though the next run restores
// the whole history. Only count the measured final submission and its visible tail.
function recoveryCandidate(state: RuntimeStateView, ctx: ExtensionContext) {
  const window = physicalContextWindow(ctx.model)
  if (!window || !ctx.model)
    return
  const branch = ctx.sessionManager.getBranch()
  const gate = branch.findLast(entry => entry.type === 'custom' && entry.customType === ROLE_RECOVERY_ENTRY_TYPE)
  if (gate?.type !== 'custom' || !isRecord(gate.data) || gate.data.status !== 'pending'
    || (gate.data.reason !== 'resume' && gate.data.reason !== 'startup'))
    return
  const messages = ctx.sessionManager.buildSessionProjection().messages.filter(message => message.role !== 'system')
  const report = messages.at(-1)
  if (report?.role !== 'custom' || report.customType !== 'pi-init-workflow-delivery-report' || typeof report.content !== 'string')
    return
  const answer = messages.at(-2)
  const model = ctx.model
  if (answer?.role === 'assistant' && (answer.stopReason !== 'stop' || answer.provider !== model.provider
    || answer.model !== model.id || answer.content.some(part => part.type === 'toolCall')))
    return
  const end = messages.length - (answer?.role === 'assistant' ? 3 : 2)
  const result = messages[end]
  if (result?.role !== 'toolResult' || result.toolName !== 'task_workflow' || result.isError !== false)
    return
  const index = messages.findLastIndex((message, i) => i < end && message.role === 'assistant')
  const owner = messages[index]
  if (owner?.role !== 'assistant' || owner.provider !== model.provider || owner.model !== model.id || owner.stopReason !== 'toolUse'
    || messages.slice(index + 1, end).some(item => item.role !== 'toolResult' || item.isError !== false))
    return
  const anchor = branch.findLastIndex(entry => entry.type === 'message' && entry.message.role === 'assistant'
    && entry.message.content.some(part => part.type === 'toolCall' && part.id === result.toolCallId))
  if (anchor < 0 || branch.slice(anchor).some(entry => entry.type === 'context_edit' || entry.type === 'compaction'))
    return
  const measured = calculateContextTokens(owner.usage)
  // UTF-8 bytes account for dense non-ASCII reports missed by the SDK's character estimate.
  // Exclude reasoning, metadata, unsubmitted input and any new system patch.
  const tail = result.content.reduce((sum, part) => sum + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), Buffer.byteLength(report.content))
  const tokens = measured + Math.floor(tail / 4)
  if (!(measured > 0) || !Number.isSafeInteger(tokens) || !shouldCompact(tokens, window, DEFAULT_COMPACTION_SETTINGS)
    || completedWorkflowBoundary(state, messages, ctx)?.toolCallId !== result.toolCallId)
    return
  const session = ctx.sessionManager.getSessionId()
  return { session, gate: JSON.stringify([session, gate.id]), leaf: ctx.sessionManager.getLeafId(), model, window, tokens }
}

export function createRecoveryCompaction(pi: Pick<ExtensionAPI, 'on'>, state: RuntimeStateView) {
  type Attempt = NonNullable<ReturnType<typeof recoveryCandidate>> & { signal?: AbortSignal }
  let pending: Attempt | undefined
  let attempted: string | undefined
  pi.on('input', async (event, ctx) => {
    if ((event.source !== 'interactive' && event.source !== 'rpc') || event.streamingBehavior || !event.text.trim() || event.text.trimStart().startsWith('/') || pending)
      return
    let candidate
    try {
      if (!eligible(state, ctx) || !ctx.isIdle())
        return
      candidate = recoveryCandidate(state, ctx)
    }
    catch {
      return
    }
    if (!candidate?.leaf || attempted === candidate.gate)
      return
    attempted = candidate.gate
    const attempt: Attempt = candidate
    pending = attempt
    try {
      await new Promise<void>((resolve, reject) => ctx.compact({ onComplete: () => resolve(), onError: reject }))
    }
    catch {
      // Pi can reject or fail compaction. Keep the original input, never enqueue a retry.
    }
    finally {
      pending = undefined
    }
    if (attempt.signal?.aborted || state.userStopRequested || state.runtimeDisposed || ctx.sessionManager.getSessionId() !== candidate.session)
      return { action: 'handled' as const }
  })

  // ctx.compact enters Pi's manual path. Check the live settings (including
  // model overrides) before a summary can be sent. Leave real /compact alone.
  return (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    if (!pending || event.reason !== 'manual')
      return
    pending.signal = event.signal
    try {
      const { model, session, leaf, window, tokens } = pending
      return !event.customInstructions && !event.willRetry && !event.signal.aborted && eligible(state, ctx)
        && ctx.model?.provider === model.provider && ctx.model.id === model.id && physicalContextWindow(ctx.model) === window
        && ctx.sessionManager.getSessionId() === session && ctx.sessionManager.getLeafId() === leaf && event.branchEntries.at(-1)?.id === leaf
        && event.preparation.settings.enabled === true && shouldCompact(tokens, window, event.preparation.settings)
    }
    catch {
      return false
    }
  }
}
