import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { ContextEvent, ContextEventResult, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { isWorkflowRunning, workflowHandoffIdentity, workflowReplanIdentity } from '../../src/workflow.ts'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import { ordinaryToolGroup, planningToolContext, roleHistoryWindows, sharedHistoryGroup } from './role-context-reuse.ts'
import { canContinueModelHistory, shareableObservation, sharedPlanningRange } from './role-context-shared.ts'
import { preferFullHistory } from './role-history-cost.ts'
import { waitingContextView } from './role-context-waiting.ts'
import { type ContextMessage, isRecord, messageRecord, identityMatches, isManagedHandoffMessage, branchContainsExactlyOneAnchor, hasCompleteToolPairs, failOpen, groupToolMessages } from './role-context-protocol.ts'

type ContextAnchor = {
  customType: string
  identity: Record<string, unknown>
  role: string
}

function currentAnchor(state: ExtensionRuntimeState, sessionId: string): ContextAnchor | undefined {
  const workflow = state.workflowState
  if (!workflow || workflow.sessionId !== sessionId)
    return
  if (workflow.status === 'replanning' && workflow.continuation?.kind === 'replan' && workflow.continuation.phase === 'queued' && state.activeRole?.role === 'architect') {
    const identity = workflowReplanIdentity(workflow)
    if (identity)
      return { customType: WORKFLOW_REPLAN_MESSAGE_TYPE, identity, role: 'architect' }
  }
  const task = workflow.tasks.find(item => item.id === workflow.currentTaskId)
  const identity = workflowHandoffIdentity(workflow)
  if (isWorkflowRunning(workflow) && task?.status === 'in_progress' && identity?.taskId === task.id && state.activeRole?.role === task.role
    && (workflow.handoff?.phase === 'queued' || workflow.handoff?.phase === 'executing'))
    return { customType: WORKFLOW_TASK_MESSAGE_TYPE, identity, role: task.role }
}

function hasManagedWork(state: ExtensionRuntimeState) {
  return Boolean(state.workflowRestoreError || (state.workflowState && ['running', 'replanning'].includes(state.workflowState.status)))
}

function canRetainInitialPlanningPrefix(
  messages: readonly ContextMessage[],
  anchorIndex: number,
  ctx: ExtensionContext,
) {
  const first = messages[anchorIndex]
  if (first.role !== 'custom' || first.customType !== WORKFLOW_TASK_MESSAGE_TYPE || !isRecord(first.details)
    || first.details.planVersion !== 0 || first.details.recoveryGeneration !== 0)
    return false
  const provider = ctx.model?.provider
  const modelId = ctx.model?.id
  if (typeof provider !== 'string' || !provider || typeof modelId !== 'string' || !modelId)
    return false
  let lastPlanningAssistant: Record<string, unknown> | undefined
  for (let index = anchorIndex - 1; index >= 0; index -= 1) {
    const record = messageRecord(messages[index])
    if (!record || record.role !== 'assistant' || record.stopReason === 'error' || record.stopReason === 'aborted')
      continue
    lastPlanningAssistant = record
    break
  }
  return Boolean(
    lastPlanningAssistant
    && lastPlanningAssistant.provider === provider
    && lastPlanningAssistant.model === modelId,
  )
}

export function activeContextView(state: ExtensionRuntimeState, event: ContextEvent, ctx: ExtensionContext, onContinuous?: () => void): ContextEventResult | undefined {
  let managedWork: boolean
  try {
    managedWork = hasManagedWork(state)
  }
  catch {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_STATE_INVALID', '持久化工作流或协调状态结构损坏；完整输入保留且不隔离')
  }
  if (!managedWork)
    return undefined
  if (state.workflowRestoreError) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_RESTORE_UNCERTAIN', '持久协作状态恢复失败；完整输入保留且不隔离')
  }

  let sessionId: string
  let branch: SessionEntry[]
  try {
    sessionId = ctx.sessionManager.getSessionId()
    branch = ctx.sessionManager.getBranch()
  }
  catch {
    if (!hasManagedWork(state))
      return undefined
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_SESSION_UNAVAILABLE', '当前 session/branch 身份不可读取')
  }
  const activeWorkflow = state.workflowState
    && (state.workflowState.status === 'running' || state.workflowState.status === 'replanning')
  if (activeWorkflow && state.workflowState?.sessionId !== sessionId) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_SESSION_MISMATCH', '当前 workflow 属于其他 session；完整输入保留且不隔离')
  }
  if (event.messages.some(message => messageRecord(message)?.role === 'system')) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_SYSTEM_MESSAGE_PRESENT', 'context 输入包含 Pi 管理的 system message；为避免触碰 system/tool 状态而保留完整输入')
  }
  const waiting = waitingContextView(state, event.messages, ctx)
  if (waiting)
    return waiting

  let anchor: ContextAnchor | undefined
  try {
    anchor = currentAnchor(state, sessionId)
  }
  catch {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_STATE_INVALID', '当前任务/request 身份结构损坏；完整输入保留且不隔离')
  }
  if (!anchor || !state.workflowState) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_HANDOFF_UNAVAILABLE', '当前任务/request/role handoff 身份无法可靠映射到 branch')
  }
  let branchMatches: boolean
  try {
    branchMatches = branchContainsExactlyOneAnchor(branch, anchor.customType, anchor.identity)
  }
  catch {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_BRANCH_INVALID', '活动 branch 结构损坏；完整输入保留且不隔离')
  }
  if (!branchMatches) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_BRANCH_MISMATCH', '当前 handoff 在活动 branch 中缺失或重复；可能发生压缩/恢复映射变化')
  }

  const anchorIndices = event.messages.flatMap((message, index) => {
    const record = messageRecord(message)
    return record?.role === 'custom'
      && record.customType === anchor.customType
      && identityMatches(record.details, anchor.identity)
      ? [index]
      : []
  })
  if (anchorIndices.length !== 1) {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_MESSAGE_BOUNDARY_UNAVAILABLE', '当前 handoff 消息在 Pi context 中缺失或重复；完整输入未裁剪')
  }
  const anchorIndex = anchorIndices[0]
  let windows: ReturnType<typeof roleHistoryWindows>
  try {
    windows = roleHistoryWindows(state.workflowState, anchor.role, event.messages, anchorIndex, branch)
  }
  catch {
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_PREVIOUS_BOUNDARY_INVALID', '历史交接边界结构损坏；完整输入保留且不隔离')
  }
  if (!windows)
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_PREVIOUS_BOUNDARY_UNAVAILABLE', '历史交接顺序或身份无法核对当前 branch；完整输入保留且不隔离')
  const groups = groupToolMessages(event.messages, 0, anchorIndex)
  if (!groups)
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_REUSE_PAIR_UNSAFE', '历史前缀工具观察配对不完整，未尝试复用裁剪')
  if (state.activeRole?.role !== anchor.role)
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_ROLE_MISMATCH', '当前 active role 与 handoff 目标不一致')

  // Reconstruct the same planning prefix on every return to the first role.
  const { first, retained, sharedReads, hasEarlierHandoff, previous } = windows
  const includePlanning = !hasEarlierHandoff && (retained.has(first) || anchor.role === 'architect')
  const sameModel = canRetainInitialPlanningPrefix(event.messages, first, ctx)
  const fullPlanning = includePlanning && sameModel
  const sharedPlanning = !fullPlanning && sameModel && (!hasEarlierHandoff || previous)
    ? sharedPlanningRange(groups, event.messages, first, previous)
    : undefined
  const planning = includePlanning && !fullPlanning ? groups.filter(group => group.indices[0] < first) : []
  const reused = planningToolContext(event.messages, planning)
  if (!reused)
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_REUSE_PAIR_UNSAFE', '规划工具观察无法核对，未尝试复用裁剪')

  let keepWindow = fullPlanning
  let shareReads = false
  const kept = reused.indices
  let lastResult = -1
  let roleToolGroups = 0
  for (const group of groups) {
    const index = group.indices[0]
    if (isManagedHandoffMessage(event.messages[index])) {
      if (lastResult >= index)
        return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_REUSE_PAIR_UNSAFE', '工具调用与结果跨越交接边界')
      keepWindow = retained.has(index)
      shareReads = sharedReads.has(index)
    }
    lastResult = Math.max(lastResult, group.lastIndex)
    const inPlanning = !!sharedPlanning && index >= sharedPlanning.start && group.lastIndex < sharedPlanning.end
    const keep = keepWindow || ((shareReads || inPlanning) && shareableObservation(group, event.messages, ctx.model, inPlanning))
    if (keep && ordinaryToolGroup(group))
      roleToolGroups++
    if (keep || sharedHistoryGroup(group, event.messages)) {
      for (const position of group.indices) kept.add(position)
    }
  }
  const messages: ContextMessage[] = []
  for (const [index, message] of event.messages.entries()) {
    if (index === first && reused.retainedGroups > 0) {
      messages.push({
        role: 'custom',
        customType: 'pi-init-prior-tool-observations',
        display: false,
        content: '以上为规划阶段的历史工具观察，供复用调查和验证。来源变化、关键缺口或必要安全复核时定向补查。历史记录不代表当前文件版本、验证结果或执行授权。',
        timestamp: message.timestamp,
      })
    }
    if (index >= anchorIndex || kept.has(index))
      messages.push(message)
  }
  if (!hasCompleteToolPairs(messages))
    return failOpen(event.messages, 'ROLE_CONTEXT_VIEW_TOOL_PAIR_UNSAFE', '裁剪后检测到不完整或重复的工具调用/结果配对')
  if (fullPlanning)
    state.traceHandoff?.(ctx, 'context.planning_prefix_retained', { prefixMessages: first })
  state.traceHandoff?.(ctx, 'context.reused', {
    retainedGroups: roleToolGroups + reused.retainedGroups,
    // Only the bounded planning fallback measures serialized character counts.
    ...(roleToolGroups === 0 ? { retainedChars: reused.retainedChars } : {}),
    omittedGroups: reused.omittedGroups,
  })
  const unchanged = messages.length === event.messages.length && messages.every((message, index) => message === event.messages[index])
  const knownBoundary = !hasEarlierHandoff || (previous ? !!sharedPlanning : event.messages[0]?.role === 'compactionSummary')
  const continuous = knownBoundary && canContinueModelHistory(state, ctx, event.messages, groups, windows)
  // Compaction can hide a preceding dispatch in the same run. A shorter
  // visible history alone is not a new role or workflow boundary.
  const handoff = previous !== undefined || sharedReads.size > 0
  if (!continuous)
    return unchanged ? undefined : { messages }
  if (unchanged || (handoff && ctx.model && hasCompleteToolPairs(event.messages)
    && preferFullHistory({ workflow: state.workflowState, role: anchor.role, model: ctx.model, branch, messages: event.messages, kept, retained, anchor: anchorIndex }))) {
    onContinuous?.()
    return undefined
  }
  return { messages }
}
