import type { BeforeProviderRequestEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../../src/value-guards.ts'
import { onEvents } from '../runtime-state.ts'

type Model = NonNullable<ExtensionContext['model']>

export type ProjectedEffortInspection = {
  hasSameModelAssistant: boolean
  firstProjectedEffort: string | undefined
  precedingAssistantItems: number
}

function supportsCodexMidConvoEffort(model: ExtensionContext['model']): model is Model {
  if (!model || model.api !== 'openai-codex-responses' || !isRecord(model.compat))
    return false
  const compat: Record<string, unknown> = model.compat
  return compat.supportsMidConvoEffort === true
}

function isSameModelAssistant(record: Record<string, unknown>, model: Model) {
  return record.provider === model.provider
    && record.api === model.api
    && record.model === model.id
}

function renderedAssistantItemCount(record: Record<string, unknown>, sameModel: boolean) {
  if (record.role !== 'assistant' || record.stopReason === 'error' || record.stopReason === 'aborted' || !Array.isArray(record.content))
    return 0
  let count = 0
  for (const block of record.content) {
    if (!isRecord(block))
      continue
    if (block.type === 'text' || block.type === 'toolCall') {
      count += 1
    }
    else if (sameModel && block.type === 'thinking' && typeof block.thinkingSignature === 'string' && block.thinkingSignature.length > 0) {
      count += 1
    }
  }
  return count
}

export function initialSameModelEffort(messages: readonly unknown[], model: Model): string | undefined {
  for (const message of messages) {
    if (!isRecord(message) || !isSameModelAssistant(message, model))
      continue
    if (renderedAssistantItemCount(message, true) === 0)
      continue
    if (typeof message.providerThinkingLevel === 'string' && message.providerThinkingLevel.length > 0)
      return message.providerThinkingLevel
  }
  return undefined
}

export function inspectProjectedContext(messages: readonly unknown[], model: Model): ProjectedEffortInspection {
  let precedingAssistantItems = 0
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'assistant')
      continue
    const sameModel = isSameModelAssistant(message, model)
    const itemCount = renderedAssistantItemCount(message, sameModel)
    if (itemCount === 0)
      continue
    if (sameModel && typeof message.providerThinkingLevel === 'string' && message.providerThinkingLevel.length > 0) {
      return {
        hasSameModelAssistant: true,
        firstProjectedEffort: message.providerThinkingLevel,
        precedingAssistantItems,
      }
    }
    precedingAssistantItems += itemCount
  }
  return {
    hasSameModelAssistant: false,
    firstProjectedEffort: undefined,
    precedingAssistantItems,
  }
}

function isPayloadAssistantOutputItem(item: unknown) {
  if (!isRecord(item))
    return false
  return item.type === 'reasoning'
    || item.type === 'function_call'
    || item.type === 'custom_tool_call'
    || (item.type === 'message' && item.role === 'assistant')
}

function findNthAssistantItemIndex(input: readonly unknown[], targetOrdinal: number) {
  let seen = 0
  for (let index = 0; index < input.length; index += 1) {
    if (!isPayloadAssistantOutputItem(input[index]))
      continue
    if (seen === targetOrdinal)
      return index
    seen += 1
  }
  return -1
}

export function normalizeCodexEffortPayload(
  payload: unknown,
  pinnedEffort: string,
  projected: ProjectedEffortInspection,
): Record<string, unknown> | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.input) || !isRecord(payload.reasoning))
    return undefined
  const localEffort = payload.reasoning.effort
  if (typeof localEffort !== 'string' || !localEffort || localEffort === pinnedEffort)
    return undefined
  if (projected.hasSameModelAssistant && projected.firstProjectedEffort !== localEffort)
    return undefined

  const update = { type: 'configuration_update', reasoning: { effort: localEffort } }
  const input = payload.input.slice()
  if (projected.hasSameModelAssistant) {
    const insertAt = findNthAssistantItemIndex(input, projected.precedingAssistantItems)
    if (insertAt < 0)
      return undefined
    input.splice(insertAt, 0, update)
  }
  else {
    input.push(update)
  }
  return {
    ...payload,
    reasoning: { ...payload.reasoning, effort: pinnedEffort },
    input,
  }
}

export function createCodexEffortBaseline(pi: Pick<ExtensionAPI, 'on'>) {
  let pending: {
    scope: string
    pinnedEffort: string
    projected?: ProjectedEffortInspection
  } | undefined

  function reset() {
    pending = undefined
  }

  function requestScope(ctx: ExtensionContext) {
    let sessionId: string | undefined
    try {
      sessionId = ctx.sessionManager?.getSessionId?.()
    }
    catch {
      return undefined
    }
    if (!sessionId || !ctx.model)
      return undefined
    return JSON.stringify([ctx.cwd, sessionId, ctx.model.provider, ctx.model.id])
  }

  function captureUnisolated(event: ContextWithSystemEvent, ctx: ExtensionContext) {
    reset()
    if (!supportsCodexMidConvoEffort(ctx.model) || !Array.isArray(event.messages))
      return
    const scope = requestScope(ctx)
    if (!scope)
      return
    const pinnedEffort = initialSameModelEffort(event.messages, ctx.model)
    if (pinnedEffort)
      pending = { scope, pinnedEffort }
  }

  function observeProjected(event: ContextWithSystemEvent, ctx: ExtensionContext) {
    if (!pending || !supportsCodexMidConvoEffort(ctx.model) || !Array.isArray(event.messages)) {
      reset()
      return
    }
    if (pending.scope !== requestScope(ctx)) {
      reset()
      return
    }
    pending.projected = inspectProjectedContext(event.messages, ctx.model)
  }

  function beforeProviderRequest(event: BeforeProviderRequestEvent, ctx: ExtensionContext) {
    const current = pending
    reset()
    if (!current?.projected || !supportsCodexMidConvoEffort(ctx.model) || current.scope !== requestScope(ctx))
      return undefined
    return normalizeCodexEffortPayload(event.payload, current.pinnedEffort, current.projected)
  }

  onEvents(pi, ['session_start', 'session_tree', 'session_compact', 'model_select', 'agent_settled', 'session_shutdown'], reset)

  return {
    captureUnisolated,
    observeProjected,
    beforeProviderRequest,
  }
}
