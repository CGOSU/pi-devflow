import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { RoleRuntime } from './role/role-runtime.ts'
import type { WorkflowDispatch } from './workflow/workflow-dispatch.ts'
import type { createWorkflowUserControl } from './workflow/workflow-user-control.ts'
import type { createWorkflowDirectionInput } from './workflow/workflow-direction-input.ts'
import type { createRoleRecovery } from './role/role-recovery.ts'
import type { createWorkflowProgressObserver } from './workflow/workflow-status-polling.ts'
import type { createWorkflowReport } from './workflow/workflow-report.ts'
import type { createRunTimingDiagnostics } from './diagnostics/run-timing-diagnostics.ts'
import { type ExtensionRuntimeState, textOf } from './runtime-state.ts'
import { findMatchingRole } from '../src/roles.ts'
import { showRoleConfigNotice } from './role/role-config-notice.ts'

type SessionDependencies = {
  directionInput: Pick<ReturnType<typeof createWorkflowDirectionInput>, 'invalidate'>
  userControl: Pick<ReturnType<typeof createWorkflowUserControl>, 'invalidate' | 'restore'>
  roleRecovery: ReturnType<typeof createRoleRecovery>
  workflowReport: ReturnType<typeof createWorkflowReport>
  workflowProgressObserver: ReturnType<typeof createWorkflowProgressObserver>
  workflowDispatch: WorkflowDispatch
  roleRuntime: RoleRuntime
  runTimingDiagnostics: Pick<ReturnType<typeof createRunTimingDiagnostics>, 'reset'>
  retireRun: () => void
  initializationFailed: (ctx: ExtensionContext) => void
}

export function registerSessionLifecycle(pi: ExtensionAPI, runtimeState: ExtensionRuntimeState, deps: SessionDependencies) {
  const { directionInput, userControl, roleRecovery, workflowReport, workflowProgressObserver, workflowDispatch, roleRuntime, runTimingDiagnostics } = deps

  function retireSession() {
    directionInput.invalidate()
    userControl.invalidate()
    deps.retireRun()
    runtimeState.roleContextGeneration += 1
    runtimeState.roleTransitionGeneration += 1
  }

  pi.on('session_shutdown', async (_event, ctx) => {
    retireSession()
    workflowReport.dispose(ctx)
    runtimeState.runtimeDisposed = true
    runTimingDiagnostics.reset()
    runtimeState.internalContinuationPending = false
    roleRecovery.reset()
    runtimeState.configuredRoleNames = []
    runtimeState.currentContext = undefined
  })

  pi.on('session_start', async (event, ctx) => {
    retireSession()
    try {
      runtimeState.runtimeDisposed = false
      runtimeState.sessionRoleConfigOverrides = {}
      runtimeState.configuredRoleNames = []
      runtimeState.activeRole = undefined
      runtimeState.workflowNoticeAcknowledgement = undefined
      runtimeState.workflowState = undefined
      runtimeState.workflowRestoreError = undefined
      runtimeState.pendingWorkflowRecovery = undefined
      runtimeState.userStopRequested = false
      runtimeState.currentContext = undefined
      roleRecovery.restore(ctx, event.reason)
      workflowDispatch.restoreWorkflowState(ctx)
      userControl.restore(ctx)
      workflowProgressObserver.observe()
      const config = await roleRuntime.readSessionRoleConfig(ctx)
      runtimeState.currentContext = ctx
      runtimeState.workflowModeStatus = config.workflowMode
      const thinkingLevel = pi.getThinkingLevel()
      const role = config.modelStrategy === 'auto' ? undefined : findMatchingRole(config, ctx.model, thinkingLevel)
      runtimeState.activeRole = role && ctx.model
        ? {
            role,
            provider: ctx.model.provider,
            model: ctx.model.id,
            thinkingLevel,
          }
        : undefined
      roleRuntime.refreshRoleStatus(ctx)
      showRoleConfigNotice(ctx, config)
      if (config.modelStrategy === 'auto' && !config.requiresAutomaticMigration && config.autoModel
        && (ctx.model?.provider !== config.autoModel.provider || ctx.model?.id !== config.autoModel.model)) {
        try {
          await roleRuntime.ensureAutoModel(ctx, config)
        }
        catch {
          // Keep startup notice/status intact; unavailable Auto models still fail closed before execution.
        }
      }
      if (!runtimeState.userStopRequested) {
        await workflowDispatch.scheduleWorkflow(ctx)
      }
    }
    catch (error) {
      deps.initializationFailed(ctx)
      ctx.ui.notify(textOf(error), 'error')
    }
  })

  pi.on('session_tree', async (event, ctx) => {
    directionInput.invalidate()
    deps.retireRun()
    workflowDispatch.restoreWorkflowState(ctx, { updateStatus: false })
    userControl.restore(ctx)
    workflowProgressObserver.observe()
    if (event.oldLeafId !== event.newLeafId) {
      runtimeState.roleContextGeneration += 1
      runtimeState.roleTransitionGeneration += 1
      runtimeState.activeRole = undefined
      runtimeState.workflowNoticeAcknowledgement = undefined
      roleRecovery.requireConfirmation(ctx, 'branch')
    }
    else {
      roleRecovery.restore(ctx)
    }
    workflowReport.updateWorkflowStatus(ctx)
  })
}
