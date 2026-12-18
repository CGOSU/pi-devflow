import { calculateContextTokens, DEFAULT_COMPACTION_SETTINGS, estimateTokens, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isDeepStrictEqual } from 'node:util'
import { executingWorkflowTask, type RuntimeStateView, type WorkflowState } from '../runtime-state.ts'
import { groupToolMessages, hasCompleteToolPairs, type ContextMessage } from './role-context-protocol.ts'
import { sharedHistoryGroup } from './role-context-reuse.ts'

type Model = { api?: string, contextWindow?: number, maxTokens?: number }

export function executingFinalTask(state: RuntimeStateView, sessionId?: string) {
  if (state.workflowState?.status !== 'running' || !Array.isArray(state.workflowState.tasks))
    return
  const active = executingWorkflowTask(state, sessionId)
  if (active && active.workflow.tasks.every(task => task === active.task || task.status === 'completed'))
    return active
}

// A role change can affect permissions without invalidating what was already sent.
export function workflowHistoryScope(state: RuntimeStateView, workflow: WorkflowState, generation = workflow.recoveryGeneration) {
  return JSON.stringify([state.roleContextGeneration, workflow.sessionId, workflow.workflowId, workflow.planVersion, generation])
}

export function physicalContextWindow(model: Model | undefined) {
  const window = model?.contextWindow
  return model?.api !== 'pi-virtual' && typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null
}

// Native compaction describes an existing transcript. Only a new generation
// needs output headroom. A virtual model has no known physical window yet.
export function historyBudget(model: Model | undefined, input: { tokensBefore: number } | { messages: ContextMessage[], measuredThrough?: number }) {
  const contextWindow = physicalContextWindow(model)
  if (!contextWindow)
    return
  try {
    let tokens = 0
    if ('tokensBefore' in input)
      tokens = input.tokensBefore
    else {
      for (const [index, message] of input.messages.entries()) {
        tokens += estimateTokens(message)
        // The completing assistant's usage includes its input, cache reads and
        // generated output. Count only new receipts and instructions after it.
        if (index === input.measuredThrough && message.role === 'assistant' && message.usage)
          tokens = Math.max(tokens, calculateContextTokens(message.usage))
      }
    }
    const reserve = 'tokensBefore' in input ? 0 : Math.max(model?.maxTokens ?? 0, DEFAULT_COMPACTION_SETTINGS.reserveTokens)
    if (Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(reserve))
      return { tokens, contextWindow, overBudget: tokens + reserve > contextWindow }
  }
  catch {
    // Unknown input size must never trigger a speculative abort or compaction.
  }
}

type Prefix = { messages: ContextMessage[], leafId: string }

function matchesPrefix(prefix: Prefix, history: ContextMessage[], owner: ContextMessage, ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch()
  const source = branch.findIndex(entry => entry.id === prefix.leafId)
  if (source < 0)
    return false
  const tail = branch.slice(source + 1)
  const next = tail.find(entry => entry.type !== 'custom')
  if (next?.type !== 'message' || !isDeepStrictEqual(next.message, owner)
    || tail.some(entry => entry.type === 'context_edit' || entry.type === 'compaction'))
    return false

  // The active role may have omitted other roles' successful tool groups.
  // Keep its exact view only if protected evidence and system deltas still
  // agree, and no previously sent receipt was removed or redacted.
  const conversation = history.filter(message => message.role !== 'system')
  const groups = groupToolMessages(conversation)
  if (!groups)
    return false
  const required = new Set(groups.filter(group => sharedHistoryGroup(group, conversation))
    .flatMap(group => group.indices.map(index => conversation[index])))
  const results = new Map(conversation.flatMap(message => message.role === 'toolResult' ? [[message.toolCallId, message] as const] : []))
  let position = 0
  for (const message of history) {
    if (message.role !== 'system' && !required.has(message))
      continue
    while (position < prefix.messages.length && !isDeepStrictEqual(prefix.messages[position], message))
      position++
    if (position === prefix.messages.length)
      return false
    position++
  }
  return prefix.messages.every(message => message.role !== 'toolResult' || isDeepStrictEqual(results.get(message.toolCallId), message))
}

export function reportHistory(ctx: ExtensionContext, prefix: Prefix, suffix: ContextMessage[], basis: ContextMessage, history?: ContextMessage[]) {
  try {
    if (suffix[0]?.role !== 'assistant' || !hasCompleteToolPairs(suffix.filter(message => message.role !== 'system'))
      || (history && !matchesPrefix(prefix, history, suffix[0], ctx)))
      return
    const messages = [...prefix.messages, ...suffix, basis]
    if (!hasCompleteToolPairs(messages.filter(message => message.role !== 'system')))
      return
    const budget = historyBudget(ctx.model, { messages, measuredThrough: prefix.messages.length })
    if (budget)
      return { messages, budget }
  }
  catch {
    // Missing branch or malformed receipts leave the local report authoritative.
  }
}
