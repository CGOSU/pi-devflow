import type { ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { isDeepStrictEqual } from 'node:util'
import { parseTaskMemoryIdentity } from '../../src/task-memory-parsing.ts'
import { isArchitectReadOnlyTool } from '../../src/tool-classification.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { hydrateWorkflowState } from '../../src/workflow.ts'
import type { RuntimeStateView, WorkflowActionIdentity, WorkflowHandoffIdentity } from '../runtime-state.ts'
import { toolResultFailed } from '../workflow/task-memory-runtime.ts'
import { ARCHITECT_CODEMODE } from './architect-permissions.ts'
import { type ContextGroup, type ContextMessage, groupToolMessages, identityMatches, isManagedHandoffMessage, isRecord, verifyPersistedWorkflowSnapshot } from './role-context-protocol.ts'

type Completion = { source: number, identity: WorkflowActionIdentity & { status: 'completed', updatedAt?: number } }
type Start = { position: number, branchIndex: number, last: WorkflowHandoffIdentity }
type Result = Extract<ContextMessage, { role: 'toolResult' }>
type RecordedResults = Map<string, { index: number, result: Result }>

function succeeded(result: Result) {
  const { details, nestedCalls } = result
  if (result.isError !== false || toolResultFailed(result))
    return false
  if (nestedCalls !== undefined && (nestedCalls.complete !== true || !nestedCalls.calls.every(call => call.status === 'ok')))
    return false
  if (!isRecord(details))
    return true
  return details.outcomeUnknown !== true && (details.calls === undefined
    || (Array.isArray(details.calls) && details.calls.every(call => isRecord(call) && call.status === 'ok' && call.outcomeUnknown !== true)))
}

// A complete call writes the workflow snapshot before Pi appends the tool result.
// Status queries can return the same snapshot, so require the actual call and its receipt.
function indexBranch(branch: readonly SessionEntry[], sessionId: string) {
  const calls = new Map<string, Completion>()
  const anchors = new Map<string, number>()
  const results: RecordedResults = new Map()
  let pending: string[] = []
  let snapshot: Completion | undefined
  for (const [index, entry] of branch.entries()) {
    if (entry.type === 'custom_message' && entry.customType === WORKFLOW_TASK_MESSAGE_TYPE) {
      const parsed = parseTaskMemoryIdentity(entry.details)
      if (!parsed.ok || anchors.has(parsed.value.handoffId))
        return
      anchors.set(parsed.value.handoffId, index)
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      pending = entry.message.stopReason === 'toolUse' && !entry.message.errorMessage
        ? entry.message.content.flatMap(part => part.type === 'toolCall' && part.name === 'task_workflow' && part.arguments?.action === 'complete' ? [part.id] : [])
        : []
      snapshot = undefined
    }
    if (entry.type === 'custom' && entry.customType === 'pi-init-workflow') {
      snapshot = undefined
      if (!pending.length || !isRecord(entry.data) || entry.data.status !== 'completed')
        continue
      const saved = hydrateWorkflowState(entry.data)
      if (!saved.ok || saved.value.sessionId !== sessionId || !saved.value.workflowId || saved.value.status !== 'completed')
        continue
      const { workflowId, planVersion, recoveryGeneration, status, updatedAt } = saved.value
      if (planVersion !== undefined && recoveryGeneration !== undefined)
        snapshot = { source: index, identity: { workflowId, sessionId, planVersion, recoveryGeneration, status, updatedAt } }
    }
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const result = entry.message
      if (results.has(result.toolCallId))
        return
      results.set(result.toolCallId, { index, result })
      if (snapshot && result.toolName === 'task_workflow' && succeeded(result) && pending.includes(result.toolCallId) && identityMatches(result.details, snapshot.identity)) {
        calls.set(result.toolCallId, snapshot)
        snapshot = undefined
      }
    }
  }
  return { calls, anchors, results }
}

function successfulTools(group: ContextGroup, messages: ContextMessage[], results: RecordedResults, start: number, end: number) {
  const head = messages[group.indices[0]]
  if (head.role !== 'assistant' || head.stopReason !== 'toolUse' || head.errorMessage || !group.calls.length
    || head.content.some(part => part.type === 'text' && part.text.trim())
    || group.failed || group.calls.some(call => call.name === 'task_workflow'))
    return false
  return group.indices.slice(1).every((index) => {
    const result = messages[index]
    if (result.role !== 'toolResult' || !succeeded(result))
      return false
    const saved = results.get(result.toolCallId)
    return saved && saved.index > start && saved.index < end && succeeded(saved.result)
      && saved.result.toolName === result.toolName && group.calls.some(call => call.id === result.toolCallId && call.name === result.toolName)
  })
}

function matchesCompletion(group: ContextGroup, messages: ContextMessage[], call: ContextGroup['calls'][number], closing: Completion, last: WorkflowHandoffIdentity) {
  const { identity } = closing
  const head = messages[group.indices[0]]
  if (head.role !== 'assistant' || head.stopReason !== 'toolUse' || head.errorMessage
    || last.workflowId !== identity.workflowId || last.planVersion !== identity.planVersion
    || last.recoveryGeneration + 1 !== identity.recoveryGeneration)
    return false
  return call.name === 'task_workflow' && isRecord(call.arguments)
    && call.arguments.action === 'complete' && (call.arguments.taskId === undefined || call.arguments.taskId === last.taskId)
    && group.indices.some((index) => {
      const result = messages[index]
      return result.role === 'toolResult' && result.toolCallId === call.id && result.toolName === 'task_workflow'
        && succeeded(result) && identityMatches(result.details, identity)
    })
}

function planningRead(message: ContextMessage) {
  if (message.role !== 'toolResult')
    return false
  if (isRecord(message.details) && message.details.calls !== undefined)
    return false
  if (message.toolName === ARCHITECT_CODEMODE)
    return message.nestedCalls?.complete === true && message.nestedCalls.calls.length > 0 && message.nestedCalls.calls.every(call => isArchitectReadOnlyTool(call.name))
  return isArchitectReadOnlyTool(message.toolName) && message.nestedCalls === undefined
}

// Walk both histories backwards from a verified plan. Stop at the first turn
// boundary, changed message, explanation, failed lookup or non-query tool.
function omitPlanningReads(start: Start, groups: ContextGroup[], messages: ContextMessage[], branch: readonly SessionEntry[], results: RecordedResults, omitted: Set<ContextMessage>) {
  const plan = groups[start.position - 1]
  if (plan?.calls.length !== 1 || plan.lastIndex >= groups[start.position].indices[0])
    return
  const [call] = plan.calls
  const head = messages[plan.indices[0]]
  const receipt = messages[plan.lastIndex]
  if (call.name !== 'task_workflow' || !isRecord(call.arguments) || call.arguments.action !== 'plan'
    || head.role !== 'assistant' || head.stopReason !== 'toolUse' || head.errorMessage
    || receipt.role !== 'toolResult' || receipt.toolName !== call.name || !succeeded(receipt))
    return
  const saved = results.get(call.id)
  if (!saved || saved.index >= start.branchIndex || !isDeepStrictEqual(saved.result, receipt))
    return
  const snapshot = branch[saved.index - 1]
  if (snapshot?.type !== 'custom' || snapshot.customType !== 'pi-init-workflow')
    return
  const parsed = hydrateWorkflowState(snapshot.data)
  if (!parsed.ok || parsed.value.continuation?.kind !== 'schedule' || parsed.value.continuation.reason !== 'plan-created')
    return
  const { workflowId, sessionId } = start.last
  const identity = { workflowId, sessionId, status: 'running', planVersion: 0, recoveryGeneration: 0, updatedAt: parsed.value.updatedAt }
  if (!identityMatches(parsed.value, identity) || !identityMatches(receipt.details, identity))
    return

  let cursor = saved.index - 2
  function matchesPrevious(message: ContextMessage) {
    while (branch[cursor]?.type === 'custom')
      cursor--
    const entry = branch[cursor--]
    return entry?.type === 'message' && isDeepStrictEqual(entry.message, message)
  }
  if (!matchesPrevious(head))
    return
  for (let position = start.position - 2; position >= 0; position--) {
    const group = groups[position]
    if (!successfulTools(group, messages, results, -1, saved.index)
      || !group.indices.slice(1).every(index => planningRead(messages[index]))
      || !group.indices.toReversed().every(index => matchesPrevious(messages[index])))
      break
    group.indices.forEach(index => omitted.add(messages[index]))
  }
}

/** Retire only tool traffic inside verified workflow intervals. Ordinary turns between them stay intact. */
export function completedWorkflowBoundary(state: RuntimeStateView, messages: ContextMessage[], ctx: ExtensionContext) {
  const workflow = state.workflowState
  if (workflow?.status !== 'completed' || state.runtimeDisposed || state.workflowRestoreError || state.pendingWorkflowRecovery || state.roleRecoveryPersistenceFailed)
    return
  try {
    const sessionId = ctx.sessionManager.getSessionId()
    if (sessionId !== workflow.sessionId)
      return
    const branch = ctx.sessionManager.getBranch()
    const source = verifyPersistedWorkflowSnapshot(branch, workflow, { requireWorkflowEntry: true })
    const groups = groupToolMessages(messages)
    if (!source || !groups)
      return
    const records = indexBranch(branch, sessionId)
    if (!records)
      return
    const omitted = new Set<ContextMessage>()
    let start: Start | undefined
    let lastAnchor = -1
    for (const [position, group] of groups.entries()) {
      const head = messages[group.indices[0]]
      if (head.role === 'custom' && head.customType === WORKFLOW_TASK_MESSAGE_TYPE) {
        const parsed = parseTaskMemoryIdentity(head.details)
        if (!parsed.ok || parsed.value.sessionId !== sessionId)
          return
        const { handoffId, workflowId } = parsed.value
        const branchIndex = records.anchors.get(handoffId)
        if (branchIndex === undefined || branchIndex <= lastAnchor)
          return
        const anchor = branch[branchIndex]
        if (anchor.type !== 'custom_message' || !identityMatches(anchor.details, parsed.value))
          return
        lastAnchor = branchIndex
        if (workflowId !== start?.last.workflowId)
          start = { position, branchIndex, last: parsed.value }
        else if (parsed.value.planVersion < start.last.planVersion || parsed.value.recoveryGeneration < start.last.recoveryGeneration)
          return
        else
          start.last = parsed.value
        continue
      }
      const call = group.calls.find(item => records.calls.has(item.id))
      if (!call || !start)
        continue
      const closing = records.calls.get(call.id)
      if (!closing || closing.source <= lastAnchor || !matchesCompletion(group, messages, call, closing, start.last))
        return
      omitPlanningReads(start, groups, messages, branch, records.results, omitted)
      for (const prior of groups.slice(start.position, position)) {
        if (prior.lastIndex >= group.indices[0])
          return
        const message = messages[prior.indices[0]]
        const task = message.role === 'custom' && message.customType === WORKFLOW_TASK_MESSAGE_TYPE
        if (task || successfulTools(prior, messages, records.results, start.branchIndex, closing.source))
          prior.indices.forEach(index => omitted.add(messages[index]))
      }
      if (closing.source === source.index) {
        if (!omitted.size || messages.slice(group.lastIndex + 1).some(isManagedHandoffMessage))
          return
        return { omitted, toolCallId: call.id }
      }
      start = undefined
    }
  }
  catch {
    // An unreadable branch cannot establish which history belongs to a completed workflow.
  }
}
