import { resolve } from 'node:path'
import { isCoreReadOnlyTool } from '../../src/tool-classification.ts'
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from '@earendil-works/pi-coding-agent'
import { workflowReplanIdentity } from '../../src/workflow-handoff.ts'
import { ARCHITECT_CODEMODE, isArchitectInspectionTool } from '../role/architect-permissions.ts'
import { fingerprint } from '../diagnostics/handoff-tool-diagnostics.ts'
import { createWorkflowProgressTracker } from '../../src/workflow-progress.ts'
import {
  executingWorkflowTask,
  isExecutionBlockedState,
  onLifecycleReset,
  type RuntimeStateView,
  type RuntimeStateAccess,
  type WorkflowState,
} from '../runtime-state.ts'
import { workflowHandoffMessageOnBranch } from './workflow-session-adapter.ts'
import { createCurrentWorkflowStatusView } from './workflow-status-view.ts'
import { createPollingSupervisor, createRejectionSupervisor } from './workflow-supervisor.ts'
import { isAwaitingArchitectureReview, replanForExtendedReads } from './workflow-action-policy.ts'

type RepeatedReadStop = 'task' | 'review'
type ObservationScope = { id: string, stop?: RepeatedReadStop }
type PendingScopedCall = { scope: string, tool: string, input: string, editPath?: string, eligible: boolean, branchAnchor?: string }

const WORKFLOW_REPEATED_READ_HINT = 'WORKFLOW_REPEATED_READ：相同范围的只读观察连续重复，未发现新信息。请依据已有事实推进或说明阻塞；持续重复将请求暂停。'
const REVIEW_REPEATED_READ_HINT = 'WORKFLOW_REPEATED_READ：待审期间多次读取未获得新信息。请复用已有结果回答或等待用户审阅；继续重复将结束本轮，计划保持待审。'
const SESSION_REPEATED_READ_HINT = 'WORKFLOW_REPEATED_READ：相同范围的只读观察连续重复，未发现新信息。请依据已有事实直接推进、收敛结论，或在准备 session_handoff 时将已排除方向记入 approachesTried。'
const REPEATED_EDIT_ERROR_HINT = 'WORKFLOW_REPEATED_TOOL_ERROR：同一目标的 edit 连续失败。请停止盲目微调替换文本，先用 read 重新核对目标文件的当前完整片段与唯一上下文；若当前修改方案不可行，请改换实现路径，或在阻塞/交接时将已试错路径记入 blockReason 或 approachesTried。'
const REPEATED_TOOL_ERROR_HINT = 'WORKFLOW_REPEATED_TOOL_ERROR：相同工具调用连续返回相同错误。请停止原样重试，先核对前置假设、参数或环境状态并改换排查/实现路径；若确认外部阻塞或方案不可行，请如实报告阻塞或在准备交接时记入 blockReason 或 approachesTried。'
const routingTools = new Set(['task_workflow', 'switch_role', 'session_handoff'])

export function createWorkflowProgressObserver(pi: ExtensionAPI, state: RuntimeStateAccess<'workflowProgressObservation'>, options: { onRepeatedRead?: (ctx: ExtensionContext, stop: RepeatedReadStop) => void | Promise<void> } = {}) {
  const tracker = createWorkflowProgressTracker()
  const pendingStatusCalls = new Set<string>()
  const pendingReads = new Map<string, PendingScopedCall>()
  const pendingFailures = new Map<string, PendingScopedCall>()
  const nonReadInFlight = new Set<string>()
  let ambiguousActivity = false
  let readScope: string | undefined
  let previousRead: string | undefined
  let repeats = 0
  let paused = false
  let failureScope: string | undefined
  let previousFailure: string | undefined
  let failureRepeats = 0
  let failureHinted = false
  function clearReads() {
    pendingReads.clear()
    previousRead = undefined
    repeats = 0
    paused = false
    readScope = undefined
  }
  function clearFailures() {
    pendingFailures.clear()
    previousFailure = undefined
    failureRepeats = 0
    failureHinted = false
    failureScope = undefined
  }
  function hasBranchAnchor(ctx: ExtensionContext, anchor: string | undefined): anchor is string {
    return anchor !== undefined && ctx.sessionManager.getBranch().some(entry => entry.id === anchor)
  }
  function trackBoundedCall<T>(map: Map<string, T>, toolCallId: string, entry: T, clear: () => void) {
    map.set(toolCallId, entry)
    if (map.size > 32)
      clear()
  }
  function popPendingCall<T extends { branchAnchor?: string }>(map: Map<string, T>, toolCallId: string, ctx: ExtensionContext, clear: () => void) {
    const call = map.get(toolCallId)
    map.delete(toolCallId)
    if (call?.branchAnchor !== undefined && !hasBranchAnchor(ctx, call.branchAnchor))
      clear()
    return call
  }
  function stagePendingCall(
    map: Map<string, PendingScopedCall>,
    toolCallId: string,
    input: string | undefined,
    entry: Omit<PendingScopedCall, 'eligible' | 'input'>,
    eligibleWhenNoOverlap: boolean,
    resetStreak: () => void,
    clear: () => void,
  ) {
    // Concurrent observations are ambiguous: never count them toward a pause or hint.
    const overlap = map.size > 0
    if (overlap) {
      resetStreak()
      for (const call of map.values()) call.eligible = false
    }
    if (input)
      trackBoundedCall(
        map,
        toolCallId,
        { ...entry, input, eligible: !overlap && eligibleWhenNoOverlap },
        clear,
      )
  }
  function isEligibleScopedCall<T extends { eligible: boolean, scope: string, tool: string, branchAnchor?: string }>(
    call: T | undefined,
    currentScope: ObservationScope | undefined,
    toolName: string,
    ctx: ExtensionContext,
  ): call is T {
    return Boolean(call?.eligible && currentScope && call.scope === currentScope.id && call.tool === toolName && hasBranchAnchor(ctx, call.branchAnchor))
  }
  function resolveScope(ctx: ExtensionContext): ObservationScope | undefined {
    if (!ctx?.isProjectTrusted?.() || isExecutionBlockedState(state))
      return undefined
    const sessionId = ctx.sessionManager?.getSessionId?.()
    if (typeof sessionId !== 'string' || !sessionId.trim())
      return undefined
    const workflow = state.workflowState
    if (!workflow) {
      const id = fingerprint(['ordinary-session', sessionId, state.activeRole ?? null, state.roleContextGeneration, state.roleTransitionGeneration])
      return id ? { id } : undefined
    }
    if (workflow.sessionId === sessionId && isAwaitingArchitectureReview(workflow)) {
      const id = fingerprint(['architecture-review', sessionId, workflow.workflowId, workflow.planVersion, workflow.recoveryGeneration, state.activeRole, state.roleContextGeneration, state.roleTransitionGeneration])
      return id ? { id, stop: 'review' } : undefined
    }
    const active = executingWorkflowTask(state, sessionId)
    if (!active || active.task.delegation || active.workflow.continuation || active.workflow.pendingRevision
      || !workflowHandoffMessageOnBranch(ctx, active.handoff))
      return undefined
    const id = fingerprint([active.workflow.workflowId, active.workflow.planVersion, active.workflow.sessionId, active.workflow.recoveryGeneration, active.task.id, active.handoff.attemptId, active.handoff.handoffId, state.activeRole, state.roleContextGeneration, state.roleTransitionGeneration])
    return id ? { id, stop: 'task' } : undefined
  }
  function syncScope(ctx: ExtensionContext) {
    const next = resolveScope(ctx)
    if (!next || next.id !== readScope) {
      clearReads()
      readScope = next?.id
    }
    if (!next || next.id !== failureScope) {
      clearFailures()
      failureScope = next?.id
    }
    return next
  }
  function observe(workflow: WorkflowState | undefined = state.workflowState, kind: 'state' | 'status-query' | 'automatic-turn' = 'state') {
    state.workflowProgressObservation = workflow ? tracker.observe(workflow, kind) : undefined
  }
  function reset(workflow: WorkflowState | undefined = state.workflowState) {
    tracker.reset()
    clearReads()
    clearFailures()
    nonReadInFlight.clear()
    ambiguousActivity = false
    pendingStatusCalls.clear()
    state.workflowProgressObservation = undefined
    observe(workflow)
  }
  pi.on('tool_call', (event, ctx) => {
    const currentScope = syncScope(ctx)
    if (!isCoreReadOnlyTool(event.toolName) && event.toolName !== 'task_workflow') {
      if (nonReadInFlight.size < 32 && event.toolCallId)
        nonReadInFlight.add(event.toolCallId)
      else ambiguousActivity = true
    }
    if (isCoreReadOnlyTool(event.toolName) && !event.parentToolCallId && currentScope && event.toolCallId) {
      const { path, offset } = (event.input ?? {}) as Record<string, unknown>
      // For native read in review, the starting line and visible result identify the slice; the requested limit does not.
      const input = currentScope.stop === 'review' && event.toolName === 'read' && typeof path === 'string'
        ? fingerprint([resolve(ctx.cwd, path), typeof offset === 'number' ? Math.max(1, offset) : 1])
        : fingerprint(event.input)
      stagePendingCall(pendingReads, event.toolCallId, input, { scope: currentScope.id, tool: event.toolName, branchAnchor: ctx.sessionManager.getBranch().at(-1)?.id }, !ambiguousActivity && nonReadInFlight.size === 0, () => {
        previousRead = undefined
        repeats = 0
        paused = false
      }, clearReads)
    }
    else if (event.toolName !== 'task_workflow' && !event.parentToolCallId)
      clearReads()
    if (!routingTools.has(event.toolName) && Boolean(event.toolName) && !event.parentToolCallId) {
      if (currentScope && currentScope.stop !== 'review' && event.toolCallId) {
        const input = fingerprint(event.input)
        const rawPath = event.toolName === 'edit' && event.input && typeof event.input === 'object'
          ? (event.input as Record<string, unknown>).path
          : undefined
        const editPath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : undefined
        stagePendingCall(pendingFailures, event.toolCallId, input, { scope: currentScope.id, tool: event.toolName, ...(editPath ? { editPath } : {}), branchAnchor: ctx.sessionManager.getBranch().at(-1)?.id }, true, () => {
          previousFailure = undefined
          failureRepeats = 0
          failureHinted = false
        }, clearFailures)
      }
      else {
        clearFailures()
      }
    }
    if (event.toolName !== 'task_workflow' || event.input?.action !== 'status' || !event.toolCallId)
      return
    pendingStatusCalls.add(event.toolCallId)
    if (pendingStatusCalls.size > 32) {
      const oldest = pendingStatusCalls.values().next()
      if (!oldest.done)
        pendingStatusCalls.delete(oldest.value)
    }
  })
  pi.on('tool_result', async (event, ctx) => {
    const currentScope = syncScope(ctx)
    nonReadInFlight.delete(event.toolCallId)
    const call = popPendingCall(pendingReads, event.toolCallId, ctx, clearReads)
    const failureCall = popPendingCall(pendingFailures, event.toolCallId, ctx, clearFailures)
    let hintText: string | undefined
    if (isCoreReadOnlyTool(event.toolName)) {
      if (event.isError)
        clearReads()
      else if (currentScope && isEligibleScopedCall(call, currentScope, event.toolName, ctx)) {
        const output = fingerprint(currentScope.stop === 'review' && event.toolName === 'read'
          ? event.content
          : [event.content, event.details])
        const key = output && fingerprint([call.tool, call.input, output])
        if (!key || key !== previousRead) {
          previousRead = key
          repeats = 0
          paused = false
        }
        else {
          repeats++
          const hint = repeats === 3
          const stop = repeats === 6 && !paused ? currentScope.stop : undefined
          if (hint || stop) {
            state.traceHandoff?.(ctx, 'workflow.suspected_loop', {
              code: 'WORKFLOW_REPEATED_READ',
              scopeHash: currentScope.id,
              inputHash: call.input,
              outputHash: output,
              repeats,
            })
          }
          if (hint) {
            hintText = currentScope.stop === 'review'
              ? REVIEW_REPEATED_READ_HINT
              : currentScope.stop === 'task' ? WORKFLOW_REPEATED_READ_HINT : SESSION_REPEATED_READ_HINT
          }
          if (stop) {
            paused = true
            await options.onRepeatedRead?.(ctx, stop)
          }
        }
      }
    }
    else if (event.toolName !== 'task_workflow' && !event.parentToolCallId)
      clearReads()
    if (!routingTools.has(event.toolName) && Boolean(event.toolName) && !event.parentToolCallId) {
      if (!event.isError)
        clearFailures()
      else if (currentScope && isEligibleScopedCall(failureCall, currentScope, event.toolName, ctx)
        && ((Array.isArray(event.content) && event.content.length > 0) || event.details !== undefined)) {
        const output = fingerprint([event.content, event.details])
        const targetHash = (failureCall.editPath && fingerprint(failureCall.editPath)) || failureCall.input
        const key = failureCall.editPath
          ? targetHash && output && fingerprint(['edit-error', targetHash])
          : output && fingerprint(['tool-error', failureCall.tool, failureCall.input, output])
        if (!key || key !== previousFailure) {
          previousFailure = key
          failureRepeats = key ? 1 : 0
          failureHinted = false
        }
        else {
          failureRepeats++
          if (failureRepeats === 3 && !failureHinted) {
            failureHinted = true
            state.traceHandoff?.(ctx, 'workflow.suspected_loop', {
              code: 'WORKFLOW_REPEATED_TOOL_ERROR',
              toolName: failureCall.tool,
              scopeHash: currentScope.id,
              inputHash: targetHash,
              outputHash: output,
              repeats: failureRepeats,
            })
            hintText = failureCall.tool === 'edit' ? REPEATED_EDIT_ERROR_HINT : REPEATED_TOOL_ERROR_HINT
          }
        }
      }
      else {
        clearFailures()
      }
    }
    if (pendingStatusCalls.delete(event.toolCallId)) {
      if (!event.isError)
        observe(undefined, 'status-query')
      return
    }
    if (event.toolName === 'task_workflow' || !event.toolName)
      return
    state.workflowProgressObservation = tracker.observeActivity(state.workflowState, `${event.toolName}${event.isError ? '（失败）' : ''}`)
    if (hintText) {
      return {
        content: [...(Array.isArray(event.content) ? event.content : []), { type: 'text' as const, text: hintText }],
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      }
    }
  })
  pi.on('agent_settled', () => observe(undefined, 'automatic-turn'))
  onLifecycleReset(pi, () => reset(undefined), {
    externalInput: () => reset(),
    branchMove: 'changed-only',
    onUnchangedBranch: () => observe(),
  })
  return { observe, reset }
}

export function createWorkflowStatusPollingGuard(pi: ExtensionAPI, state: RuntimeStateView) {
  const active = createPollingSupervisor()
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'assistant')
      return
    if (message.stopReason !== 'toolUse' || !Array.isArray(message.content))
      return active.reset()
    const calls = message.content.filter(item => item.type === 'toolCall')
    const polls = calls.every(item => item.name === 'task_workflow' && item.arguments?.action === 'status')
    active.begin(polls ? calls.map(item => item.id) : [])
  })
  let previousKey: string | undefined
  let previousCallId: string | undefined
  let stopped = false
  let fullObserved = false
  let sourcesObserved = false
  function reset() {
    active.reset()
    previousKey = undefined
    previousCallId = undefined
    stopped = false
    fullObserved = false
    sourcesObserved = false
  }
  function observe(toolCallId: string, ctx: ExtensionContext, request: { detail?: unknown, evidenceIds?: readonly string[] } = {}, memory?: unknown) {
    const view = createCurrentWorkflowStatusView(state)
    if (view.kind === 'workflow' && view.activity === 'executing'
      && !isExecutionBlockedState(state) && executingWorkflowTask(state, ctx.sessionManager.getSessionId())) {
      previousKey = undefined
      const identity = fingerprint([view.identity, view.pendingRevision, state.activeRole, state.roleContextGeneration, state.roleTransitionGeneration])
      if (identity)
        return active.observe(identity, toolCallId, request.detail, memory)
    }
    active.reset()
    const waiting = view.kind === 'restore-error' || (view.kind === 'workflow'
      && ['paused', 'execution-blocked', 'waiting-dispatch', 'waiting-task', 'compaction-stalled'].includes(view.activity))
    if (state.runtimeDisposed || !waiting
      || (state.workflowState && state.workflowState.sessionId !== ctx.sessionManager.getSessionId())) {
      reset()
      return { stop: false as const }
    }
    const key = fingerprint({ sessionId: ctx.sessionManager.getSessionId(), workflow: state.workflowState, role: state.activeRole, contextGeneration: state.roleContextGeneration, roleTransitionGeneration: state.roleTransitionGeneration, roleRecoveryPending: state.roleRecoveryPending, roleRecoveryPersistenceFailed: state.roleRecoveryPersistenceFailed, pendingWorkflowRecovery: state.pendingWorkflowRecovery, workflowRestoreError: state.workflowRestoreError, userStopRequested: state.userStopRequested, workflowDispatchInFlight: state.workflowDispatchInFlight, internalContinuationPending: state.internalContinuationPending,
    })
    if (!key) {
      reset()
      return { stop: false as const }
    }
    const full = request.detail === 'full'
    const sources = Array.isArray(request.evidenceIds) && request.evidenceIds.length > 0 && request.evidenceIds.length <= 8
      && request.evidenceIds.every(id => typeof id === 'string' && id.trim().length > 0 && id.length <= 256)
    if (key !== previousKey) {
      previousKey = key
      previousCallId = toolCallId
      stopped = false
      fullObserved = full
      sourcesObserved = sources
      return { stop: false as const }
    }
    if (previousCallId === toolCallId && !stopped)
      return { stop: false as const }
    // An explicit detail/source read provides new content once per scope. Switching query
    // shapes or source IDs repeatedly must not reset the no-progress budget.
    if (!stopped && ((full && !fullObserved) || (sources && !sourcesObserved))) {
      fullObserved ||= full
      sourcesObserved ||= sources
      previousCallId = toolCallId
      return { stop: false as const }
    }
    const firstStop = !stopped
    previousCallId = toolCallId
    stopped = true
    return { stop: true as const, firstStop, code: 'WORKFLOW_STATUS_NO_PROGRESS' as const }
  }
  onLifecycleReset(pi, reset, { agentStart: true, modelSelect: true, externalInput: true })
  return { observe }
}

function successfulInspection(pi: ExtensionAPI, result: TurnEndEvent['toolResults'][number]) {
  if (result.isError !== false || !Array.isArray(result.content)
    || !result.content.some(item => item?.type === 'image' || (item?.type === 'text' && typeof item.text === 'string' && item.text.trim())))
    return false
  if (result.toolName !== ARCHITECT_CODEMODE)
    return isArchitectInspectionTool(pi, result.toolName)
  // A script can emit text without querying anything. Only the SDK records the calls it actually made.
  const nested = result.nestedCalls
  return nested?.complete === true && Array.isArray(nested.calls)
    && nested.calls.some(call => call?.status === 'ok' && isArchitectInspectionTool(pi, call.name))
}

export function createRepeatedRejectionGuard(pi: ExtensionAPI, state: RuntimeStateView, onRepeatedReplanRejection?: (ctx: ExtensionContext) => void) {
  const supervisor = createRejectionSupervisor()
  let scope: string | undefined
  let replan: { identity: string, count: number, turn?: { index: number, rejected: Set<string> } } | undefined
  function replanScope(ctx: ExtensionContext) {
    const workflow = state.workflowState
    if (!onRepeatedReplanRejection || workflow?.status !== 'replanning' || workflow.sessionId !== ctx.sessionManager.getSessionId()
      || ctx.signal?.aborted || !ctx.isProjectTrusted()
      || replanForExtendedReads(state)?.phase !== 'queued')
      return
    return fingerprint([workflowReplanIdentity(workflow), state.activeRole, state.roleContextGeneration, state.roleTransitionGeneration, state.userStopGeneration])
  }
  // A single assistant response can propose many tools before receiving the first rejection.
  // Wait for all results so a successful query in the same batch counts regardless of call order.
  pi.on('turn_start', (event, ctx) => {
    const identity = replanScope(ctx)
    if (!identity) {
      replan = undefined
      return
    }
    if (identity !== replan?.identity)
      replan = { identity, count: 0 }
    replan.turn = { index: event.turnIndex, rejected: new Set() }
  })
  pi.on('turn_end', (event, ctx) => {
    const turn = replan?.turn
    if (!replan || !turn || turn.index !== event.turnIndex)
      return
    delete replan.turn
    if ((!turn.rejected.size && !replan.count) || replan.identity !== replanScope(ctx) || event.outcome !== 'completed'
      || event.message?.role !== 'assistant' || !Array.isArray(event.message.content) || !Array.isArray(event.toolResults))
      return
    const calls = new Map(event.message.content.flatMap(item => item?.type === 'toolCall' ? [[item.id, item.name] as const] : []))
    const results = event.toolResults.filter(result => result?.role === 'toolResult' && calls.get(result.toolCallId) === result.toolName)
    if (results.some(result => successfulInspection(pi, result)))
      replan.count = 0
    else if (results.some(result => result.isError && turn.rejected.has(result.toolCallId))) {
      replan.count++
      if (replan.count === 3)
        onRepeatedReplanRejection?.(ctx)
    }
  })
  function reset() {
    supervisor.reset()
    scope = undefined
    replan = undefined
  }
  function observe(event: { toolName: string, toolCallId: string, action?: unknown, role?: unknown, code: string, error?: unknown }, ctx: ExtensionContext) {
    const workflow = state.workflowState
    const task = workflow?.tasks.find(item => item.id === workflow.currentTaskId)
    const sessionId = ctx.sessionManager.getSessionId()
    if (event.code === 'WORKFLOW_EXECUTION_NOT_AUTHORIZED' && !routingTools.has(event.toolName)) {
      const current = replanScope(ctx)
      if (current) {
        // Late calls from a retired turn must not consume the new handoff's budget.
        if (replan?.identity === current)
          replan.turn?.rejected.add(event.toolCallId)
        return { stop: false as const }
      }
    }
    const awaitingReview = workflow?.sessionId === sessionId && isAwaitingArchitectureReview(workflow)
      && !state.workflowRestoreError && !state.pendingWorkflowRecovery
      && !state.roleRecoveryPending && !state.roleRecoveryPersistenceFailed
    const reviewOnly = awaitingReview && event.code === 'WORKFLOW_EXECUTION_NOT_AUTHORIZED'
    const identity = fingerprint({
      sessionId,
      workflowId: workflow?.workflowId,
      planVersion: workflow?.planVersion,
      status: workflow?.status,
      pauseReason: workflow?.pauseReason,
      awaitingReview,
      taskId: task?.id,
      taskStatus: task?.status,
      outcomeUnknown: task?.outcomeUnknown,
      handoff: workflow?.handoff,
      recoveryGeneration: workflow?.recoveryGeneration,
      role: state.activeRole,
      contextGeneration: state.roleContextGeneration,
    })
    if (scope !== identity) {
      supervisor.reset()
      scope = identity
    }
    if (!workflow || !['running', 'replanning', 'paused'].includes(workflow.status) || (workflow.status === 'running' && !task))
      return { stop: false as const }
    // Review rejections share the gate code; unhashable inputs share a separate bucket.
    const key = reviewOnly ? event.code : fingerprint([event.toolName, event.action, event.role, event.code])
    const corrective = identity && key && event.toolName === 'task_workflow'
      && (event.action === 'complete' || event.action === 'checkpoint')
      && !isExecutionBlockedState(state) && executingWorkflowTask(state, sessionId)
    const result = supervisor.observe(key, event.toolCallId, corrective ? event.error : undefined)
    return { ...result, reviewOnly, code: 'WORKFLOW_REJECTION_NO_PROGRESS' as const }
  }
  onLifecycleReset(pi, reset, { externalInput: true })
  return { observe, reset, checkpointAdvanced: supervisor.checkpointAdvanced }
}
