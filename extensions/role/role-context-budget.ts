import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { TASK_MEMORY_MESSAGE } from '../../src/task-memory-protocol.ts'
import { Buffer } from 'node:buffer'
import type { ContextEvent } from '@earendil-works/pi-coding-agent'
import { fingerprint } from '../diagnostics/handoff-tool-diagnostics.ts'
import { carriesUserConstraints, groupToolMessages, isRecord } from './role-context-protocol.ts'
import type { ContextGroup } from './role-context-protocol.ts'

type Message = ContextEvent['messages'][number]
const ANCHORS = new Set([WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE, TASK_MEMORY_MESSAGE, 'pi-init-role-handoff', 'pi-init-workflow-paused-context', 'pi-init-workflow-waiting-context', 'pi-init-role-recovery', 'pi-init-role-context-view-diagnostic'])

export function contextByteBudget(contextWindow?: number) {
  return typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.max(8_000, Math.min(192_000, Math.floor(contextWindow * 1.5)))
    : 192_000
}

export function boundContextWindow(messages: Message[], budgetBytes: number | null = 192_000, summarizedToolCallIds: ReadonlySet<string> = new Set()) {
  let sizes: number[]
  try {
    sizes = messages.map(message => Buffer.byteLength(JSON.stringify(message)))
  }
  catch {
    return { messages, inputBytes: 0, outputBytes: 0, budgetBytes, checkpointed: false, overBudget: true, omittedMessages: 0, reason: 'unserializable-context' }
  }
  const inputBytes = sizes.reduce((sum, bytes) => sum + bytes, 2 + Math.max(0, messages.length - 1))
  const unchanged = (reason: string) => ({ messages, inputBytes, outputBytes: inputBytes, budgetBytes, checkpointed: false, overBudget: budgetBytes !== null && inputBytes > budgetBytes, omittedMessages: 0, reason })
  if (budgetBytes === null)
    return unchanged('sdk-token-budget')
  if (inputBytes <= budgetBytes)
    return unchanged('within-budget')
  if (messages.some(message => (message as { role: string }).role === 'system'))
    return unchanged('system-message-present')
  const units = groupToolMessages(messages)
  if (!units)
    return unchanged('unsafe-tool-pairs')
  const pinned = new Set<ContextGroup>()
  const anchors = new Map<string, ContextGroup>()
  for (const unit of units) {
    const message = messages[unit.indices[0]]
    if (carriesUserConstraints(message.role))
      pinned.add(unit)
    if (message.role === 'custom' && ANCHORS.has(message.customType))
      anchors.set(message.customType, unit)
  }
  for (const unit of anchors.values()) pinned.add(unit)
  for (const unit of units) {
    const summarized = unit.calls.length > 0 && unit.calls.every(call => summarizedToolCallIds.has(call.id))
    if (unit.uncertain || (unit.failed && !summarized) || unit.indices.includes(messages.length - 1))
      pinned.add(unit)
  }
  const archiveLimit = Math.max(1_600, Math.min(12_000, Math.floor(budgetBytes / 3)))
  const unitBytes = (unit: ContextGroup) => unit.indices.reduce((sum, index) => sum + sizes[index] + 1, 0)
  let used = [...pinned].reduce((sum, unit) => sum + unitBytes(unit), 2)
  // Pruning only successes when protected evidence fills the budget erases task progress.
  if (used + archiveLimit > budgetBytes)
    return unchanged('protected-content-over-budget')
  const selected = new Set(pinned)
  for (const unit of [...units].sort((a, b) => b.lastIndex - a.lastIndex)) {
    if (selected.has(unit))
      continue
    const bytes = unitBytes(unit)
    if (used + bytes <= budgetBytes - archiveLimit) {
      selected.add(unit)
      used += bytes
    }
  }
  const removed = units.filter(unit => !selected.has(unit))
  if (!removed.length)
    return unchanged('protected-content-over-budget')
  const toolCounts: Record<string, number> = {}
  for (const unit of removed) for (const call of unit.calls) toolCounts[call.name] = (toolCounts[call.name] ?? 0) + 1
  const notes: Record<string, unknown>[] = []
  const omittedMessagesCount = removed.reduce((sum, unit) => sum + unit.indices.length, 0)
  const observationCount = removed.reduce((sum, unit) => sum + unit.calls.length, 0)
  const checkpoint = (): Message => ({ role: 'custom', customType: 'pi-init-context-checkpoint', display: false, timestamp: 0, content: '[PI-INIT 有界上下文检查点] 旧工具组/回复已从本次模型视图归档，session/branch 历史未改写。以下是历史观察，不证明当前版本、验证通过或执行授权；不得重放已经执行的修改、命令或提交。缺少关键事实时定向核对当前文件/状态，未知副作用仍按原安全门处理。\n' + JSON.stringify({
    omittedMessages: omittedMessagesCount,
    toolCounts,
    observationCount,
    observations: notes,
  }) } as Message)
  let checkpointMessage = checkpoint()
  let checkpointBytes = Buffer.byteLength(JSON.stringify(checkpointMessage))
  for (let r = removed.length - 1; r >= 0 && notes.length < 16; r--) {
    const unit = removed[r]
    for (const call of unit.calls) {
      if (notes.length >= 16)
        break
      let result: Message | undefined
      for (const index of unit.indices) {
        const candidate = messages[index]
        if (candidate.role === 'toolResult' && candidate.toolCallId === call.id) {
          result = candidate
          break
        }
      }
      const content = result?.role === 'toolResult' ? result.content : []
      const text = Array.isArray(content)
        ? content.filter((part): part is { type: 'text', text: string } => isRecord(part) && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
        : typeof content === 'string'
          ? content
          : ''
      notes.push({ toolCallId: call.id, tool: call.name, inputHash: fingerprint(call.arguments), argumentsExcerpt: JSON.stringify(call.arguments)?.slice(0, 240), outputHash: fingerprint(content), outputChars: text.length, resultExcerpt: text.slice(-240), isError: result?.role === 'toolResult' ? result.isError : undefined })
      const candidateCheckpoint = checkpoint()
      const candidateBytes = Buffer.byteLength(JSON.stringify(candidateCheckpoint))
      if (candidateBytes > archiveLimit) {
        notes.pop()
        break
      }
      checkpointMessage = candidateCheckpoint
      checkpointBytes = candidateBytes
    }
  }
  const kept = new Set<number>()
  for (const unit of selected) {
    for (const index of unit.indices)
      kept.add(index)
  }
  const projected: Message[] = []
  let keptBytes = 0
  for (let index = 0; index < messages.length; index++) {
    if (kept.has(index)) {
      projected.push(messages[index])
      keptBytes += sizes[index]
    }
  }
  const latestConstraint = projected.findLastIndex(message => carriesUserConstraints(message.role))
  projected.splice(latestConstraint + 1, 0, checkpointMessage)
  const outputBytes = 2 + keptBytes + checkpointBytes + Math.max(0, projected.length - 1)
  return { messages: projected, inputBytes, outputBytes, budgetBytes, checkpointed: true, overBudget: outputBytes > budgetBytes, omittedMessages: messages.length - projected.length + 1, reason: outputBytes > budgetBytes ? 'protected-content-over-budget' : 'checkpoint' }
}
