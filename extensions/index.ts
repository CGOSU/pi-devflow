import {
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { createAgentLifecycle } from './agent-lifecycle.ts'
import { registerSessionLifecycle } from './session-lifecycle.ts'
import { clearWorkflowStopped, isWorkflowRunning, markWorkflowStopped, markWorkflowTaskOutcomeUnknown, resetWorkflowNudges } from '../src/workflow.ts'
import { createWorkflowRevisionInput, workflowTaskCorrectionInput } from './workflow/workflow-revision-input.ts'
import { createWorkflowDirectionInput } from './workflow/workflow-direction-input.ts'
import { isExternalRunSource } from '../src/run-timing.ts'
import { registerExtensionCommand } from './extension-command.ts'
import { registerProjectTool } from './project-tool.ts'
import { projectTaskContext } from './project-task-context.ts'
import { registerWorkflowTool } from './workflow/workflow-tool.ts'
import { registerRoleTool } from './role/role-tool.ts'
import { createRoleRuntime } from './role/role-runtime.ts'
import { registerActivityStatusSources } from './activity-status-registration.ts'
import { guardArchitectToolCall } from './role/architect-boundary.ts'
import { registerArchitectCodemode } from './role/architect-codemode.ts'
import { registerObservations } from './observations.ts'
import { registerSourceReceipts } from './workflow/source-receipts.ts'
import { registerObservationUsage } from './session/observation-usage.ts'
import { architectReadGuidance, checkArchitectTool } from './role/architect-permissions.ts'
import { createRoleToolVisibility } from './role/role-tool-visibility.ts'
import { createDocsBoundary } from './role/docs-boundary.ts'
import { createExtensionRuntimeState, textOf } from './runtime-state.ts'
import { createWorkflowActions } from './workflow/workflow-actions.ts'
import { createWorkflowDispatch, type WorkflowDispatch } from './workflow/workflow-dispatch.ts'
import { createWorkflowMessages } from './workflow/workflow-messages.ts'
import { createWorkflowReport } from './workflow/workflow-report.ts'
import { createWorkflowStore, type WorkflowStore } from './workflow/workflow-store.ts'
import { createRunTimingView } from './run-timing-view.ts'
import { renderRunTimingReport } from './run-timing-renderer.ts'
import { registerEditGuard } from './edit-guard.ts'
import { createRoleRecovery } from './role/role-recovery.ts'
import { createCodexEffortBaseline } from './role/codex-effort-baseline.ts'
import { stabilizeCompactionToolPrefix } from './role/compaction-tool-prefix.ts'
import { stabilizeSystemInstructionPrefix } from './role/system-instruction-prefix.ts'
import { createRoleContextView } from './role/role-context-view.ts'
import { createRoleContextPipeline } from './role/role-context-pipeline.ts'
import { registerContextCapacity, registerRecoveryEstimate } from './role/role-context-capacity.ts'
import { createRunTimingDiagnostics } from './diagnostics/run-timing-diagnostics.ts'
import { createRuntimeRoutingContext } from './role/runtime-routing-context.ts'
import type { RunTimingEntryData } from './run-timing-view.ts'
import { createDiagnosticControls } from './diagnostics/diagnostic-controls.ts'
import { createHandoffDiagnostics } from './diagnostics/handoff-diagnostics.ts'
import { createRoleHandoff } from './role/role-handoff.ts'
import { createWorkflowToolBinding } from './workflow/workflow-tool-binding.ts'
import { createWorkflowStatusPollingGuard, createWorkflowProgressObserver, createRepeatedRejectionGuard } from './workflow/workflow-status-polling.ts'
import { createWorkflowDelivery } from './workflow/workflow-delivery.ts'
import { createWorkflowUserControl } from './workflow/workflow-user-control.ts'
import { createTaskMemoryRuntime } from './workflow/task-memory-runtime.ts'
import { registerAbnormalToolGuard } from './abnormal-tool-guard.ts'
import { registerNoEditReadGuard } from './no-edit-read-guard.ts'
import { createSessionHandoff, outgoingTransfer } from './session/session-handoff-runtime.ts'
import { registerSourceCompaction } from './session/source-compaction.ts'

type ScaffoldRuntime = typeof import('./scaffold-runtime.ts')
const RUN_TIMING_ENTRY_TYPE = 'pi-init-run-timing'
/*
 * Wiring order: several callbacks below reference collaborators declared further down (userControl,
 * sessionHandoff, roleHandoff, rejectionGuard, directionInput, workflowStore, workflowDispatch). That is safe
 * only because Pi calls these callbacks from event handlers, never while this factory runs. Do not invoke a
 * callback during construction; a call before its target is declared throws a ReferenceError.
 * extension-lifecycle tests construct the extension and emit events, which covers this contract.
 */
export default function initProjectExtension(pi: ExtensionAPI) {
  const runtimeState = createExtensionRuntimeState()
  const workflowBinding = createWorkflowToolBinding(pi, runtimeState)
  const agentLifecycle = createAgentLifecycle(pi, runtimeState, workflowBinding)
  const taskMemory = createTaskMemoryRuntime(pi, runtimeState, workflowBinding, ctx => userControl.suspend(ctx, 'task-memory-unavailable'), (ctx, id, dependencies) => sessionHandoff.readEvidence(ctx, id, dependencies), (ctx) => {
    rejectionGuard.checkpointAdvanced()
    const next = runtimeState.workflowState ? resetWorkflowNudges(runtimeState.workflowState) : undefined
    if (!next || next === runtimeState.workflowState)
      return
    try {
      workflowStore.persistWorkflowState(next, ctx)
    }
    catch (error) {
      userControl.suspend(ctx, 'task-memory-progress-unavailable')
      throw error
    }
  })
  function endArchitectureReviewTurn(ctx: ExtensionContext, reason?: string) {
    // The plan is already paused; end the round without adding a user stop.
    roleHandoff.reset()
    ctx.abort()
    if (reason)
      ctx.ui.notify(`${reason}本轮已停止，计划仍待审。批准当前计划：/devflow workflow resume；要改方向：发送「重规划：<新方向>」，修订后仍待审。`, 'warning')
  }
  const workflowProgressObserver = createWorkflowProgressObserver(pi, runtimeState, {
    onRepeatedRead: (ctx, stop) => {
      if (stop === 'review') {
        endArchitectureReviewTurn(ctx, '待审期间重复读取未获得新信息。')
      }
      else {
        userControl.suspend(ctx, 'repeated-read')
      }
    },
  })
  const { activityStatus, observeHistory } = registerActivityStatusSources(pi, runtimeState)
  const roleContextView = createRoleContextView(runtimeState)
  registerContextCapacity(pi, runtimeState)
  const roleRecovery = createRoleRecovery(pi, runtimeState, (event, ctx, code) => {
    if (runtimeState.userStopRequested) {
      ctx.abort()
      return
    }
    const rejection = rejectionGuard.observe({ ...event, action: event.input?.action, role: event.input?.role, code }, ctx)
    if (!rejection.stop)
      return
    if (!rejection.reviewOnly) {
      userControl.suspend(ctx, 'repeated-guard-rejection')
      return
    }
    endArchitectureReviewTurn(ctx, rejection.firstStop
      ? '待审计划的执行门禁已被反复触发。'
      : undefined)
    if (rejection.firstStop) {
      runtimeState.traceHandoff?.(ctx, 'workflow.rejection_stopped', { toolCallId: event.toolCallId, code: rejection.code })
    }
  })
  const codexEffortBaseline = createCodexEffortBaseline(pi)
  pi.on('context_with_system', stabilizeCompactionToolPrefix)
  pi.on('context_with_system', stabilizeSystemInstructionPrefix)
  pi.on('context_with_system', codexEffortBaseline.captureUnisolated)
  createRoleContextPipeline(pi, runtimeState, { contextView: roleContextView.context, taskMemory, observeHistory })
  const runTimingDiagnostics = createRunTimingDiagnostics(
    pi,
    () => Boolean(runtimeState.workflowState && isWorkflowRunning(runtimeState.workflowState)),
  )
  let workflowDispatch: WorkflowDispatch
  let workflowReport: ReturnType<typeof createWorkflowReport>
  let workflowStore: WorkflowStore
  const workflowMessages = createWorkflowMessages(runtimeState, {
    pi,
    dependencyEvidenceIds: (ctx, taskId) => sessionHandoff.dependencyEvidenceIds(ctx, taskId),
    setInternalContinuationPending: (value) => {
      runtimeState.internalContinuationPending = value
    },
    persistWorkflowState: (next, ctx) => workflowStore.persistWorkflowState(next, ctx),
  })
  const roleRuntime = createRoleRuntime(pi, runtimeState, {
    activityStatus,
    getWorkflowState: () => runtimeState.workflowState,
    acknowledgeRoleRecovery: roleRecovery.acknowledge,
  })
  const roleHandoff = createRoleHandoff(pi, runtimeState, { getActiveRole: roleRuntime.activeRoleFor, requireRecovery: roleRecovery.requireConfirmation })
  const userControl = createWorkflowUserControl(pi, runtimeState, {
    retire: () => {
      roleHandoff.reset()
      directionInput.invalidate()
    },
    readConfig: roleRuntime.resolveSessionRoleConfig,
    interrupt: (ctx) => {
      const current = runtimeState.workflowState
      if (!current || current.status !== 'running' || !current.currentTaskId || !['executing', 'queued', 'dispatching'].includes(current.handoff?.phase ?? ''))
        return
      const next = markWorkflowTaskOutcomeUnknown(current, { taskId: current.currentTaskId, reason: '活动回合中断或失败；已发生的副作用需核对，不自动重放。' })
      try {
        workflowStore.persistWorkflowState(next, ctx)
      }
      catch (error) {
        runtimeState.pendingWorkflowRecovery ??= next
        throw error
      }
    },
    stopTimer: (ctx, stopped) => {
      const current = runtimeState.workflowState
      if (!current || runtimeState.workflowRestoreError || current.sessionId !== ctx.sessionManager.getSessionId())
        return
      const next = stopped ? markWorkflowStopped(current) : clearWorkflowStopped(current)
      if (next === current)
        return
      try {
        workflowStore.persistWorkflowState(next, ctx)
      }
      catch (error) {
        ctx.ui.notify(
          stopped
            ? '工作流计时标记未保存：' + textOf(error) + '；本次停止期间可能计入运行耗时，不影响任务状态。'
            : '工作流计时标记未保存：' + textOf(error) + '；本次继续后的运行耗时可能少计，下一次状态保存将恢复计时，不影响任务状态。',
          'warning',
        )
      }
    },
  })
  pi.on('tool_call', (event, ctx) => {
    // Share one source check within this synchronous dispatch, never across calls.
    const architect = roleRuntime.activeRoleFor(ctx)?.role === 'architect' ? checkArchitectTool(pi, event.toolName) : undefined
    if (architect && 'block' in architect)
      return architect
    const rejection = roleRecovery.onToolCall(event, ctx, architect)
    if (rejection)
      return rejection
    const stopped = userControl.guardToolCall(event)
    if (stopped?.block) {
      ctx.abort()
      return stopped
    }
    return guardArchitectToolCall(event, ctx, runtimeState, architect)
  })

  const prepareLoadout = createRoleToolVisibility(pi, runtimeState, roleRuntime)
  const runtimeRoutingContext = createRuntimeRoutingContext(runtimeState, {
    getActiveRole: roleRuntime.activeRoleFor,
    architectReadGuidance: ctx => architectReadGuidance(pi, runtimeState, ctx),
  })
  pi.on('before_agent_start', projectTaskContext)
  pi.on('before_agent_start', runtimeRoutingContext.beforeAgentStart)
  pi.on('context_with_system', runtimeRoutingContext.contextWithSystem)
  createDocsBoundary(pi, ctx => roleRuntime.activeRoleFor(ctx)?.role)
  registerAbnormalToolGuard(pi, ctx => userControl.suspend(ctx, 'abnormal-tool-arguments'))
  registerEditGuard(pi)
  workflowReport = createWorkflowReport(runtimeState, {
    roleRuntime,
    activityStatus,
  })
  workflowStore = createWorkflowStore(runtimeState, {
    pi,
    onWorkflowPersisted: workflow => workflowProgressObserver.observe(workflow),
    traceWorkflowPersisted: ctx => runtimeState.traceHandoff?.(ctx, 'workflow.persisted'),
    updateWorkflowStatus: workflowReport.updateWorkflowStatus,
  })
  workflowDispatch = createWorkflowDispatch(runtimeState, {
    roleRuntime,
    messages: workflowMessages,
    report: workflowReport,
    store: workflowStore,
    toolsSettled: workflowBinding.generalToolsSettled,
    offerSessionHandoff: ctx => sessionHandoff.beforeDispatch(ctx),
    guardSessionHandoff: (ctx) => {
      if (outgoingTransfer(ctx, runtimeState.workflowState))
        sessionHandoff.beforeDispatch(ctx)
    },
    setCurrentContext: (ctx) => {
      runtimeState.currentContext = ctx
    },
  })
  const sessionHandoff = createSessionHandoff(pi, runtimeState, {
    persist: workflowStore.persistWorkflowState,
    restore: workflowDispatch.restoreWorkflowState,
    schedule: workflowDispatch.scheduleWorkflow,
    toolsSettled: workflowBinding.toolsSettled,
    generalToolsSettled: workflowBinding.generalToolsSettled,
  })
  const workflowActions = createWorkflowActions(runtimeState, {
    roleRuntime,
    dispatch: workflowDispatch,
    report: workflowReport,
    store: workflowStore,
    taskMemory,
    freshSession: sessionHandoff.fresh,
    resumeExecution: userControl.resume,
    startNewTask: userControl.startNewTask,
  })
  let scaffoldRuntimePromise: Promise<ScaffoldRuntime> | undefined
  function loadScaffoldRuntime() {
    return scaffoldRuntimePromise ??= import('./scaffold-runtime.ts')
  }
  pi.registerEntryRenderer<RunTimingEntryData>(RUN_TIMING_ENTRY_TYPE, (entry, _options, theme) => {
    const data = entry.data && typeof entry.data === 'object'
      ? entry.data as RunTimingEntryData
      : {}
    return renderRunTimingReport(createRunTimingView(data), theme)
  })

  pi.on('model_select', (_event, ctx) => {
    runtimeState.currentContext = ctx
    roleRuntime.refreshRoleStatus(ctx)
  })
  const captureWorkflowRevisionInput = createWorkflowRevisionInput(runtimeState, {
    persistWorkflowState: workflowStore.persistWorkflowState,
    scheduleWorkflow: workflowDispatch.scheduleWorkflow,
  })

  const directionInput = createWorkflowDirectionInput(runtimeState, {
    readConfig: roleRuntime.resolveSessionRoleConfig,
    activeRoleFor: roleRuntime.activeRoleFor,
    revise: captureWorkflowRevisionInput,
    hasOutgoingTransfer: ctx => Boolean(outgoingTransfer(ctx, runtimeState.workflowState)),
  })

  pi.on('input', async (event, ctx) => {
    if (typeof event.text === 'string' && event.text.trim().startsWith('/'))
      return { action: 'continue' }
    const inputGeneration = isExternalRunSource(event.source) ? directionInput.invalidate() : undefined
    const userHandled = await userControl.input(event, ctx)
    if (userHandled?.action === 'handled')
      return userHandled
    if (userHandled?.action === 'continue' || userHandled?.action === 'transform') {
      runTimingDiagnostics.captureInput(event.source)
      return userHandled
    }
    const handled = (await captureWorkflowRevisionInput(event, ctx)) ? { action: 'handled' as const } : undefined
    if (handled)
      return handled
    const direction = workflowTaskCorrectionInput(runtimeState, event, ctx)
      ?? (inputGeneration === undefined ? undefined : await directionInput.handle(event, ctx, inputGeneration))
    if (direction?.action === 'handled')
      return direction
    runTimingDiagnostics.captureInput(event.source)
    return direction ?? { action: 'continue' }
  })

  agentLifecycle.register({ userControl, roleRuntime, roleHandoff, workflowDispatch, runTimingDiagnostics })
  registerSessionLifecycle(pi, runtimeState, {
    directionInput,
    userControl,
    roleRecovery,
    workflowReport,
    workflowProgressObserver,
    workflowDispatch,
    roleRuntime,
    runTimingDiagnostics,
    retireRun() {
      agentLifecycle.retireRun()
      roleHandoff.reset()
    },
    initializationFailed: ctx => diagnostics.trace(ctx, 'pi-init.initialization_failed'),
  })

  registerExtensionCommand(pi, runtimeState, {
    roleRuntime,
    workflowActions,
    userControl,
    sessionHandoff,
    loadScaffoldRuntime,
    diagnosticsCommand: (args, ctx) => diagnosticControls.command(args, ctx),
    trace: (...args) => diagnostics.trace(...args),
  })

  registerProjectTool(pi, loadScaffoldRuntime)
  registerSourceReceipts(pi, runtimeState, workflowBinding)
  const { archiveScript, willPreviewRead } = registerObservations(pi, runtimeState, prepareLoadout)
  registerObservationUsage(pi)
  registerNoEditReadGuard(pi, willPreviewRead)
  registerArchitectCodemode(pi, runtimeState, prepareLoadout, archiveScript)

  registerWorkflowTool(pi, runtimeState, {
    prepareLoadout,
    workflowActions,
    roleRecovery,
    workflowBinding,
    userControl,
    observeStatusPolling: (id, ctx, request, memory) => statusPollingGuard.observe(id, ctx, request, memory),
    observeRejection: (event, ctx) => rejectionGuard.observe(event, ctx),
    prepareDelivery: (id, finalTaskId) => workflowDelivery.prepare(id, finalTaskId),
    isReportDisplayed: id => workflowDelivery.isReportDisplayed(id),
  })

  registerRoleTool(pi, runtimeState, {
    prepareLoadout,
    roleRuntime,
    roleHandoff,
    userControl,
    observeRejection: (event, ctx) => rejectionGuard.observe(event, ctx),
  })
  const statusPollingGuard = createWorkflowStatusPollingGuard(pi, runtimeState)
  const rejectionGuard = createRepeatedRejectionGuard(pi, runtimeState, ctx => userControl.suspend(ctx, 'repeated-guard-rejection'))
  const workflowDelivery = createWorkflowDelivery(pi, runtimeState)
  // Inspect the final visible history after role selection, archives and delivery.
  registerSourceCompaction(pi, runtimeState)
  pi.on('context_with_system', codexEffortBaseline.observeProjected)
  registerRecoveryEstimate(pi, runtimeState)
  pi.on('before_provider_request', codexEffortBaseline.beforeProviderRequest)
  const diagnostics = createHandoffDiagnostics(pi, runtimeState)
  const diagnosticControls = createDiagnosticControls(diagnostics)
  pi.registerCommand('blackbox', {
    description: '运行诊断：menu 面板，export 有限脱敏导出，clear 确认清理，resume 显式恢复后续记录（project/global/handoff；不上传）',
    handler: async (args, ctx) => {
      await diagnosticControls.command(args, ctx)
    },
  })
}
