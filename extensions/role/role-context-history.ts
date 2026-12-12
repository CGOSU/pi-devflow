import { DEFAULT_COMPACTION_SETTINGS, estimateTokens, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isDeepStrictEqual } from 'node:util'
import { toolResultFacts } from '../../src/tool-result.ts'
import { groupToolMessages, hasCompleteToolPairs, protectedHistoryGroup, type ContextMessage } from './role-context-protocol.ts'

type Model = { api?: string, contextWindow?: number, maxTokens?: number }

export function physicalContextWindow(model: Model | undefined) {
  const window = model?.contextWindow
  return model?.api !== 'pi-virtual' && typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null
}

// Native compaction describes an existing transcript. Only a new generation
// needs output headroom. A virtual model has no known physical window yet.
export function historyBudget(model: Model | undefined, input: { tokensBefore: number } | { messages: ContextMessage[] }) {
  const contextWindow = physicalContextWindow(model)
  if (!contextWindow)
    return
  try {
    const tokens = 'tokensBefore' in input ? input.tokensBefore : input.messages.reduce((sum, message) => sum + estimateTokens(message), 0)
    const reserve = 'tokensBefore' in input ? 0 : Math.max(model?.maxTokens ?? 0, DEFAULT_COMPACTION_SETTINGS.reserveTokens)
    if (Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(reserve))
      return { tokens, contextWindow, overBudget: tokens + reserve > contextWindow }
  }
  catch {
    // Unknown input size must never trigger a speculative abort or compaction.
  }
}

type Prefix = { messages: ContextMessage[], leafId: string }

function matchesPrefix(prefix: Prefix, required: ContextMessage[], owner: ContextMessage, ctx: ExtensionContext) {
  try {
    const branch = ctx.sessionManager.getBranch()
    const source = branch.findIndex(entry => entry.id === prefix.leafId)
    if (source < 0)
      return false
    // Only diagnostic/workflow metadata may intervene between the request and its answer.
    const next = branch.slice(source + 1).find(entry => entry.type !== 'custom')
    if (next?.type !== 'message' || next.message.role !== 'assistant' || !isDeepStrictEqual(next.message, owner))
      return false
    let position = 0
    for (const message of required) {
      while (position < prefix.messages.length && !isDeepStrictEqual(prefix.messages[position], message))
        position++
      if (position === prefix.messages.length)
        return false
      position++
    }
    return true
  }
  catch {
    return false
  }
}

function protectedHistory(messages: ContextMessage[]) {
  const conversation = messages.filter(message => message.role !== 'system')
  const groups = groupToolMessages(conversation)
  // A detached result from an old request can precede an intact completion.
  // Preserve the input if the incomplete prefix may contain failure evidence.
  if (!groups) {
    for (const message of conversation) {
      if (message.role === 'assistant')
        return
      if (message.role === 'toolResult') {
        const facts = toolResultFacts(message)
        if (facts.failed || facts.uncertain)
          return
      }
    }
    return messages.filter(message => message.role !== 'toolResult')
  }
  const pinned = new Set(groups.filter(group => protectedHistoryGroup(group, conversation))
    .flatMap(group => group.indices.map(index => conversation[index])))
  return messages.filter(message => message.role === 'system' || pinned.has(message))
}

export function selectReportHistory(
  ctx: ExtensionContext,
  original: ContextMessage[],
  basis: ContextMessage,
  start: number,
  verified: boolean,
  prefix?: Prefix,
) {
  function candidate(history: ContextMessage[], decision: string) {
    const messages = [...history, basis]
    return { messages, decision, budget: historyBudget(ctx.model, { messages }) }
  }
  if (start < 0)
    return candidate(original, 'context_preserved')
  if (verified) {
    const shared = candidate(original, 'completed_view_shared')
    if (shared.budget?.overBudget === false)
      return shared
  }
  const required = protectedHistory(original.slice(0, start))
  const suffix = original.slice(start)
  if (!required || !hasCompleteToolPairs(suffix.filter(message => message.role !== 'system')))
    return candidate(original, 'context_preserved')
  if (prefix && matchesPrefix(prefix, required, original[start], ctx)) {
    const retained = candidate([...prefix.messages, ...suffix], 'task_prefix_retained')
    if (retained.budget?.overBudget === false && hasCompleteToolPairs(retained.messages.filter(message => message.role !== 'system')))
      return retained
  }
  return candidate([...required, ...suffix], 'context_projected')
}
