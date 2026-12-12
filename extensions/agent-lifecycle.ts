import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { RoleRuntime } from './role/role-runtime.ts'
import type { WorkflowDispatch } from './workflow/workflow-dispatch.ts'
import type { createWorkflowUserControl } from './workflow/workflow-user-control.ts'
import type { ExtensionRuntimeState } from './runtime-state.ts'
import type { createWorkflowToolBinding } from './workflow/workflow-tool-binding.ts'
import type { createRoleHandoff } from './role/role-handoff.ts'
import type { createRunTimingDiagnostics } from './diagnostics/run-timing-diagnostics.ts'
import { workflowActionIdentity } from '../src/workflow.ts'
import { clearRoleConfigNotice } from './role/role-config-notice.ts'

type AgentDependencies = {
  userControl: ReturnType<typeof createWorkflowUserControl>
  roleRuntime: RoleRuntime
  roleHandoff: ReturnType<typeof createRoleHandoff>
  workflowDispatch: WorkflowDispatch
  runTimingDiagnostics: ReturnType<typeof createRunTimingDiagnostics>
}

// Observe failures before task memory. Register the run handlers after input routing.
export function createAgentLifecycle(pi: ExtensionAPI, runtimeState: ExtensionRuntimeState, workflowBinding: ReturnType<typeof createWorkflowToolBinding>) {
  let assistantFailureScope: string | undefined
  let failedAssistant: object | undefined
  function executionScope(ctx: ExtensionContext) {
    return JSON.stringify([ctx.sessionManager.getSessionId(), runtimeState.roleContextGeneration, runtimeState.roleTransitionGeneration, runtimeState.activeRole, workflowActionIdentity(runtimeState.workflowState), runtimeState.workflowState?.handoff?.handoffId])
  }
  pi.on('message_end', (event, ctx) => {
    if (event.message.role !== 'assistant' || workflowBinding.isCurrentSource(event.message, ctx) === false)
      return
    assistantFailureScope = ['error', 'aborted'].includes(event.message.stopReason) ? executionScope(ctx) : undefined
    failedAssistant = assistantFailureScope ? event.message : undefined
  })

  let workflowTaskConsumptionRunActive = false
  function clearRunFailure() {
    assistantFailureScope = undefined
    failedAssistant = undefined
  }
  function resetAgentRun() {
    runtimeState.agentRunActive = false
    workflowTaskConsumptionRunActive = false
  }

  function retireRun() {
    clearRunFailure()
    resetAgentRun()
  }

  function register({ userControl, roleRuntime, roleHandoff, workflowDispatch, runTimingDiagnostics }: AgentDependencies) {
    pi.on('before_agent_start', (_event, ctx) => {
      clearRunFailure()
      runtimeState.traceHandoff?.(ctx, 'agent.continuation', { internal: runtimeState.internalContinuationPending })
      runTimingDiagnostics.beforeAgentStart(runtimeState.internalContinuationPending)
      runtimeState.internalContinuationPending = false
    })

    pi.on('agent_start', (_event, ctx) => {
      if (runtimeState.userStopRequested && !userControl.allowsExternalTurn()) {
        ctx.abort()
        return
      }
      clearRoleConfigNotice(ctx)
      roleHandoff.reset() // A host-started run consumes any waiting continuation.
      runtimeState.agentRunActive = true
      workflowTaskConsumptionRunActive = !runtimeState.userStopRequested
      runtimeState.currentContext = ctx
      roleRuntime.refreshRoleStatus(ctx)
      runtimeState.internalContinuationPending = false
      runTimingDiagnostics.agentStart()
    })

    pi.on('message_start', (event, ctx) => {
      if (!workflowTaskConsumptionRunActive)
        return
      workflowDispatch.markCurrentTaskStartedFromMessage(ctx, event.message)
    })

    pi.on('agent_end', () => resetAgentRun())

    pi.on('agent_settled', async (_event, ctx) => {
      resetAgentRun()
      runtimeState.currentContext = ctx
      roleRuntime.refreshRoleStatus(ctx)
      if (runtimeState.userStopRequested) {
        runTimingDiagnostics.settle()
        userControl.settled()
        return
      }
      if (assistantFailureScope === executionScope(ctx) && runtimeState.workflowState
        && ['running', 'replanning'].includes(runtimeState.workflowState.status)) {
        const resumeGuard = !_event.aborted && failedAssistant ? workflowBinding.providerFailureGuard(failedAssistant, ctx) : undefined
        clearRunFailure()
        userControl.suspend(ctx, resumeGuard ? 'provider-request-failed' : 'assistant-failure', !resumeGuard, resumeGuard)
        if (resumeGuard)
          ctx.ui.notify('模型请求失败，已停止自动请求；当前任务身份与已保存成果保留。处理网络、限额或凭据问题后说“继续”，无需重试整个任务。', 'warning')
        runTimingDiagnostics.settle()
        userControl.settled()
        return
      }
      if (await roleHandoff.schedule(ctx)) {
        if (runtimeState.roleRecoveryPending || runtimeState.roleRecoveryPersistenceFailed)
          runTimingDiagnostics.settle()
        return
      }
      runTimingDiagnostics.settle()

      await workflowDispatch.scheduleWorkflow(ctx)
    })
  }

  return { register, retireRun }
}
