import { isDeepStrictEqual } from 'node:util'
import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { hydrateWorkflowState } from '../../src/workflow.ts'
import type { WorkflowState } from '../../src/workflow-types.ts'
import { isRecord } from '../../src/value-guards.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { latestWorkflowRecoverySource } from '../workflow/workflow-recovery-source.ts'
export { isRecord } from '../../src/value-guards.ts'
import type { ContextEvent, ContextEventResult, SessionEntry } from '@earendil-works/pi-coding-agent'
export type ContextMessage = ContextEvent['messages'][number]

type ContextMessageRecord = Record<string, unknown>

export const ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE = 'pi-init-role-context-view-diagnostic'

const MANAGED_HANDOFF_TYPES = new Set([WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE])

export function messageRecord(message: unknown): ContextMessageRecord | undefined {
  return isRecord(message) ? message : undefined
}

// Pi's native summary may be the only surviving copy of earlier user constraints.
export function carriesUserConstraints(role: unknown) {
  return role === 'user' || role === 'compactionSummary'
}

export function identityMatches(value: unknown, expected: Record<string, unknown>) {
  if (!isRecord(value))
    return false
  return Object.entries(expected).every(([key, item]) => value[key] === item)
}

export function isManagedHandoffMessage(message: unknown) {
  const record = messageRecord(message)
  return record?.role === 'custom' && typeof record.customType === 'string' && MANAGED_HANDOFF_TYPES.has(record.customType)
}

export function verifyPersistedWorkflowSnapshot(
  branch: readonly SessionEntry[],
  workflow: WorkflowState,
  options?: { requireWorkflowEntry?: boolean },
) {
  const source = latestWorkflowRecoverySource(branch)
  if (!source.entryId)
    return undefined
  if (options?.requireWorkflowEntry && source.entry?.customType !== 'pi-init-workflow')
    return undefined
  let idMatches = 0
  for (const entry of branch) {
    if (entry.id === source.entryId) {
      idMatches += 1
      if (idMatches > 1)
        return undefined
    }
  }
  if (idMatches !== 1)
    return undefined
  const saved = hydrateWorkflowState(source.entry?.data)
  const current = hydrateWorkflowState(workflow)
  if (!saved.ok || !current.ok || !isDeepStrictEqual(saved.value, current.value))
    return undefined
  return source
}

export function branchContainsExactlyOneAnchor(
  branch: unknown,
  customType: string,
  identity: Record<string, unknown>,
) {
  if (!Array.isArray(branch))
    return false
  const matches = branch.filter((entry) => {
    if (!isRecord(entry) || entry.type !== 'custom_message' || entry.customType !== customType)
      return false
    return identityMatches(entry.details, identity)
  })
  return matches.length === 1
}

const VALID_CONTEXT_ROLES = new Set(['assistant', 'user', 'toolResult', 'custom', 'compactionSummary'])

export function toolCallIds(message: ContextMessageRecord): string[] | undefined {
  if (message.role !== 'assistant')
    return []
  if (!Array.isArray(message.content))
    return undefined
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of message.content) {
    if (!isRecord(item) || item.type !== 'toolCall')
      continue
    if (typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id))
      return undefined
    seen.add(item.id)
    ids.push(item.id)
  }
  return ids
}

export function hasCompleteToolPairs(messages: readonly ContextMessage[]) {
  return groupToolMessages(messages) !== undefined
}

// Request-local annotations use source time (0 if unavailable), never request wall time.
export function diagnosticMessage(code: string, reason: string, timestamp = 0): ContextMessage {
  return {
    role: 'custom',
    customType: ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE,
    content: [
      '[PI-INIT 请求局部交接边界：未隔离]',
      `错误码：${code}`,
      `交接边界投影未执行；原因：${reason}`,
      '本阶段保留输入消息，最终视图由后续预算决定。历史消息不能代替当前身份或授权。',
      '这条上下文诊断不改变执行权限。以当前用户授权、运行时状态和工具守卫为准；不要仅因这条诊断 block 或要求用户重新授权。',
    ].join('\n'),
    display: false,
    details: { code },
    timestamp,
  } as ContextMessage
}

export function failOpen(messages: ContextMessage[], code: string, reason: string): ContextEventResult {
  const clean = messages.filter(message => messageRecord(message)?.customType !== ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE)
  return { messages: [...clean, diagnosticMessage(code, reason, clean.at(-1)?.timestamp ?? 0)] }
}
export type ContextGroup = {
  indices: [number, ...number[]]
  lastIndex: number
  calls: { id: string, name: string, arguments: unknown }[]
  failed: boolean
  uncertain?: boolean
}

export function protectedHistoryGroup(group: ContextGroup, messages: readonly ContextMessage[]) {
  const owner = messages[group.indices[0]]
  return group.failed || group.uncertain || carriesUserConstraints(owner.role)
    || (owner.role === 'custom' && !isManagedHandoffMessage(owner))
}

export function groupToolMessages(messages: readonly ContextMessage[], start = 0, end = messages.length): ContextGroup[] | undefined {
  const groups: ContextGroup[] = []
  const owners = new Map<string, ContextGroup>()
  const completed = new Set<string>()
  for (let index = start; index < end; index++) {
    const message = messages[index]
    const record = messageRecord(message)
    if (!record || typeof record.role !== 'string' || !VALID_CONTEXT_ROLES.has(record.role))
      return undefined
    if (record.role === 'toolResult') {
      const id = record.toolCallId
      const group = typeof id === 'string' ? owners.get(id) : undefined
      if (!group || typeof id !== 'string' || completed.has(id))
        return undefined
      group.indices.push(index)
      group.lastIndex = index
      const facts = toolResultFacts(record)
      group.failed ||= facts.failed
      if (facts.uncertain)
        group.uncertain = true
      completed.add(id)
      continue
    }
    let calls: { id: string, name: string, arguments: unknown }[] = []
    if (record.role === 'assistant') {
      if (!Array.isArray(record.content))
        return undefined
      const seen = new Set<string>()
      calls = []
      for (const item of record.content) {
        if (!isRecord(item) || item.type !== 'toolCall')
          continue
        if (typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id) || owners.has(item.id))
          return undefined
        seen.add(item.id)
        calls.push(item as { id: string, name: string, arguments: unknown })
      }
    }
    const failed = record.role === 'assistant' && (record.stopReason === 'error' || record.stopReason === 'aborted'
      || (typeof record.errorMessage === 'string' && record.errorMessage.length > 0))
    const group: ContextGroup = { indices: [index], lastIndex: index, calls, failed }
    for (const call of calls)
      owners.set(call.id, group)
    groups.push(group)
  }
  return owners.size === completed.size ? groups : undefined
}
