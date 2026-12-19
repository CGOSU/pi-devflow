import type { ExtensionAPI, SessionEntry, TurnEndEvent } from '@earendil-works/pi-coding-agent'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../../src/observation-tools.ts'
import { TASK_MEMORY_LIMITS } from '../../src/task-memory-protocol.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { isRecord } from '../../src/value-guards.ts'
import { sameWorkflowHandoffIdentity } from '../../src/workflow-handoff.ts'
import { fingerprint } from '../diagnostics/handoff-tool-diagnostics.ts'
import { executingWorkflowTask, isExecutionBlockedState, type RuntimeStateView } from '../runtime-state.ts'
import { isSuccessfulTaskSource } from './task-memory-runtime.ts'
import { workflowHandoffMessageOnBranch } from './workflow-session-adapter.ts'
import type { createWorkflowToolBinding } from './workflow-tool-binding.ts'

const RECEIPTS = 'pi-devflow-source-receipts-v1'
const archiveQueries = new Set<string>([DIRECT_OBSERVATION, ...OBSERVATION_TOOLS, 'obs_recall'])
type Result = TurnEndEvent['toolResults'][number]
type Binding = Pick<ReturnType<typeof createWorkflowToolBinding>, 'source'>

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= TASK_MEMORY_LIMITS.evidenceIdLength && /^[a-zA-Z0-9_-]+$/.test(id)
}

function signature(result: Result) {
  return fingerprint([result.toolCallId, result.toolName, result.timestamp, result.content])
}

function eligible(result: Result) {
  const details = isRecord(result.details) ? result.details : undefined
  const calls = result.nestedCalls?.calls ?? details?.calls
  return result.toolName !== 'session_handoff' && !archiveQueries.has(result.toolName)
    && toolResultFacts(result).confirmed
    && !(Array.isArray(calls) && calls.length && calls.every(call => archiveQueries.has(call.name)))
}

// Pi assigns the real source IDs only after message_end. Record the decision
// once, independently of memory snapshots, before the next model request.
export function registerSourceReceipts(pi: ExtensionAPI, state: RuntimeStateView, binding: Binding) {
  pi.on('turn_end', (event, ctx) => {
    try {
      if (event.outcome !== 'completed' || event.message?.role !== 'assistant' || event.message.stopReason !== 'toolUse'
        || !event.toolResults?.length || event.toolResultEntryIds?.length !== event.toolResults.length
        || isExecutionBlockedState(state) || !ctx.isProjectTrusted?.())
        return
      const active = executingWorkflowTask(state, ctx.sessionManager.getSessionId())
      if (!active || active.task.delegation || !sameWorkflowHandoffIdentity(active.handoff, binding.source(event.message, ctx))
        || !workflowHandoffMessageOnBranch(ctx, active.handoff))
        return
      const branch = ctx.sessionManager.getBranch()
      const owner = branch.findLast(entry => (entry.type === 'message' && entry.message.role === 'assistant')
        || (entry.type === 'custom' && entry.customType === RECEIPTS))
      if (!owner || owner.id !== event.messageEntryId || owner.type !== 'message' || owner.message.role !== 'assistant')
        return
      const calls = new Set(owner.message.content.flatMap(part => part.type === 'toolCall' ? [part.id] : []))
      const sources = []
      for (const [index, result] of event.toolResults.entries()) {
        const id = event.toolResultEntryIds[index]
        if (!validId(id) || !calls.has(result.toolCallId) || !eligible(result))
          continue
        const entry = branch.findLast(item => item.id === id)
        if (entry?.type !== 'message' || entry.message.role !== 'toolResult'
          || !isSuccessfulTaskSource(branch, id, active.handoff, 'attempt'))
          continue
        const hash = signature(result)
        if (hash && (entry.message === result || hash === signature(entry.message)))
          sources.push({ id, hash })
      }
      if (sources.length)
        pi.appendEntry(RECEIPTS, { owner: owner.id, sources })
    }
    catch {
      // A label is optional. Source lookup and validation still use Pi's entries.
    }
  })
}

// Match the original (pre-preview) result. Never infer labels from unmarked
// history on reload, or drop an old label when the active role changes.
export function sourceReceiptsOnBranch(branch: SessionEntry[]) {
  if (!branch.some(entry => entry.type === 'custom' && entry.customType === RECEIPTS))
    return
  const edited = new Set(branch.flatMap(entry => entry.type === 'context_edit' ? [entry.targetId] : []))
  const results = new Map<string, string>()
  const labels = new Map<string, { id: string, hash: string }>()
  let owner: string | undefined
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      owner = entry.id
      results.clear()
    }
    else if (entry.type === 'message' && entry.message.role === 'toolResult') {
      results.set(entry.id, entry.message.toolCallId)
    }
    else if (entry.type === 'custom' && entry.customType === RECEIPTS && owner && !edited.has(owner)
      && isRecord(entry.data) && entry.data.owner === owner && Array.isArray(entry.data.sources)) {
      for (const item of entry.data.sources) {
        if (!isRecord(item) || !validId(item.id)
          || typeof item.hash !== 'string' || edited.has(item.id))
          continue
        const call = results.get(item.id)
        if (call && !labels.has(call))
          labels.set(call, { id: item.id, hash: item.hash })
      }
    }
  }
  return (original: Result, visible: Result) => {
    const label = labels.get(original.toolCallId)
    if (!label || !toolResultFacts(original).confirmed || signature(original) !== label.hash)
      return visible
    // A later, duplicated receipt must not inherit a previous call's source.
    labels.delete(original.toolCallId)
    return { ...visible, content: [...visible.content, { type: 'text' as const, text: '来源ID=' + label.id }] }
  }
}
