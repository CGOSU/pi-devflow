import type { ContextEvent, SessionEntry } from '@earendil-works/pi-coding-agent'
import { TASK_MEMORY_MESSAGE } from '../../src/task-memory-protocol.ts'
import { parseTaskMemoryIdentity } from '../../src/task-memory-parsing.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { WorkflowState } from '../../src/workflow-types.ts'
import { type ContextGroup, identityMatches, isManagedHandoffMessage, isRecord, protectedHistoryGroup } from './role-context-protocol.ts'

type Message = ContextEvent['messages'][number]
const MAX_GROUPS = 8
const MAX_CHARS = 32_000

function branchHandoffs(branch: readonly SessionEntry[]) {
  const saved = []
  const duplicate = new Set<string>()
  const ids = new Set<string>()
  for (const entry of branch) {
    if (entry.type !== 'custom_message'
      || (entry.customType !== WORKFLOW_TASK_MESSAGE_TYPE && entry.customType !== WORKFLOW_REPLAN_MESSAGE_TYPE))
      continue
    saved.push(entry)
    const id = isRecord(entry.details) && entry.details.handoffId
    if (typeof id !== 'string')
      continue
    if (ids.has(id))
      duplicate.add(id)
    ids.add(id)
  }
  return { saved, duplicate }
}

function validGeneration(value: unknown, maximum: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum
}

// Walk the visible handoffs backwards against the branch. A missing middle
// boundary would otherwise attribute another role's work to its predecessor.
export function roleHistoryWindows(
  workflow: WorkflowState,
  role: string,
  messages: readonly Message[],
  anchorIndex: number,
  branch: readonly SessionEntry[],
) {
  const { saved, duplicate } = branchHandoffs(branch)
  const tasks = new Map(workflow.tasks.map(task => [task.id, task]))
  const revisions = new Set(workflow.revisions.filter(item => item.status === 'applied').map(item => item.revisionId))
  const retained = new Set<number>([anchorIndex])
  const sharedReads = new Set<number>()
  let first = anchorIndex
  let cursor = saved.length
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isManagedHandoffMessage(message))
      continue
    const entry = saved[--cursor]
    if (index > anchorIndex || message.role !== 'custom' || !isRecord(message.details)
      || !entry || entry.customType !== message.customType || !identityMatches(entry.details, message.details))
      return
    const identity = message.details
    if (identity.sessionId !== workflow.sessionId || typeof identity.workflowId !== 'string' || !identity.workflowId
      || typeof identity.handoffId !== 'string' || !identity.handoffId || duplicate.has(identity.handoffId))
      return
    if (identity.workflowId !== workflow.workflowId)
      return { retained, sharedReads, first, hasEarlierHandoff: true, previous: { index, workflowId: identity.workflowId } }
    if (index === anchorIndex)
      continue
    first = index
    if (!validGeneration(identity.planVersion, workflow.planVersion) || !validGeneration(identity.recoveryGeneration, workflow.recoveryGeneration))
      return
    if (message.customType === WORKFLOW_TASK_MESSAGE_TYPE) {
      const parsed = parseTaskMemoryIdentity(identity)
      if (!parsed.ok)
        return
      const task = tasks.get(parsed.value.taskId)
      // Only the last attempt of a completed task can supply role history.
      tasks.delete(parsed.value.taskId)
      if (task?.status === 'completed') {
        const window = task.role === role ? retained : sharedReads
        window.add(index)
      }
    }
    else if (typeof identity.revisionId !== 'string' || !identity.revisionId) {
      return
    }
    else if (revisions.delete(identity.revisionId)) {
      const window = role === 'architect' ? retained : sharedReads
      window.add(index)
    }
  }
  return { retained, sharedReads, first, hasEarlierHandoff: cursor > 0 }
}

export function sharedHistoryGroup(group: ContextGroup, messages: readonly Message[]) {
  const head = messages[group.indices[0]]
  if (head.role === 'custom' && (head.customType === TASK_MEMORY_MESSAGE || head.customType === 'pi-init-workflow-continuation'))
    return false
  return protectedHistoryGroup(group, messages)
}

export function ordinaryToolGroup(group: ContextGroup) {
  return !group.failed && !group.uncertain && group.calls.length > 0
    && !group.calls.some(call => call.name === 'switch_role' || call.name === 'task_workflow')
}

// The bounded fallback applies only to investigations before the first dispatch.
export function planningToolContext(messages: readonly Message[], groups: readonly ContextGroup[]) {
  const indices = new Set<number>()
  let retainedGroups = 0
  let retainedChars = 0
  let omittedGroups = 0
  const start = groups.findLastIndex(group => messages[group.indices[0]].role === 'user')
  for (let i = groups.length - 1; start >= 0 && i > start; i--) {
    const group = groups[i]
    if (!ordinaryToolGroup(group))
      continue
    if (retainedGroups >= MAX_GROUPS) {
      omittedGroups++
      continue
    }
    let chars: number
    try {
      chars = group.indices.reduce((total, index) => total + JSON.stringify(messages[index]).length, 0)
    }
    catch {
      return undefined
    }
    if (retainedChars + chars > MAX_CHARS) {
      omittedGroups++
      continue
    }
    retainedGroups++
    retainedChars += chars
    for (const index of group.indices) indices.add(index)
  }
  return { indices, retainedGroups, retainedChars, omittedGroups }
}
