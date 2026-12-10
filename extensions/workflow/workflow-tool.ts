import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { WORKFLOW_RECOMMENDED_TASKS } from '../../src/workflow.ts'
import { ARCHITECT_ALLOWED_ACTIONS_TEXT } from '../role/architect-boundary.ts'
import { taskWorkflowParameters } from './workflow-tool-parameters.ts'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import type { createWorkflowActions } from './workflow-actions.ts'
import type { createRoleRecovery } from '../role/role-recovery.ts'
import type { createWorkflowToolBinding } from './workflow-tool-binding.ts'
import type { createWorkflowUserControl } from './workflow-user-control.ts'
import type { createWorkflowStatusPollingGuard, createRepeatedRejectionGuard } from './workflow-status-polling.ts'
import type { createWorkflowDelivery } from './workflow-delivery.ts'
import { fingerprint } from '../diagnostics/handoff-tool-diagnostics.ts'
import { renderWorkflowPauseResult } from './workflow-pause-renderer.ts'
import { createWorkflowPauseView } from './workflow-pause-view.ts'
import { renderWorkflowOperationFailure, renderWorkflowPresentation } from './workflow-result-renderer.ts'
import { workflowPresentationFromDetails } from './workflow-presentation.ts'
import { createWorkflowStatusView } from './workflow-status-view.ts'
import { formatWorkflowStatusText } from './workflow-status-renderer.ts'

export function registerWorkflowTool(pi: ExtensionAPI, runtimeState: ExtensionRuntimeState, dependencies: {
  workflowActions: Pick<ReturnType<typeof createWorkflowActions>, 'runTaskWorkflowAction'>
  roleRecovery: Pick<ReturnType<typeof createRoleRecovery>, 'guardToolCall'>
  workflowBinding: Pick<ReturnType<typeof createWorkflowToolBinding>, 'bind'>
  userControl: Pick<ReturnType<typeof createWorkflowUserControl>, 'guardToolCall' | 'suspend'>
  observeStatusPolling: ReturnType<typeof createWorkflowStatusPollingGuard>['observe']
  observeRejection: ReturnType<typeof createRepeatedRejectionGuard>['observe']
  prepareDelivery: ReturnType<typeof createWorkflowDelivery>['prepare']
}) {
  const { workflowActions, roleRecovery, workflowBinding, userControl, observeStatusPolling, observeRejection, prepareDelivery } = dependencies
  pi.registerTool<typeof taskWorkflowParameters>({
    name: 'task_workflow',
    label: 'Task Workflow',
    description:
      `Manage an architecture-led sequential task workflow with a recommended size of ${WORKFLOW_RECOMMENDED_TASKS} tasks (a soft planning guideline, not a limit). The Architect analyzes, decides and plans, with allowlisted local read-only inspection for current decisions; executable tasks must use non-architect roles and the runtime rejects architect as a task role. Tasks complete one at a time, and the next task starts automatically after verified completion. Pause for an explicit user request (including session handoff), an explicit architecture review, or a real blocker.`,
    promptSnippet: 'Create and advance an architecture-led sequential implementation task workflow',
    promptGuidelines: [
      `architect 在本工具只可用 ${ARCHITECT_ALLOWED_ACTIONS_TEXT}。仅 architect 可 plan/replan，执行任务交非 architect。按可验收交付物拆分，写明 task、acceptanceCriteria 和依赖。auto 下两项以内确需持久调度时在 plan 设 orchestration=required，off 仍拒绝。只要方案时不派发实现。仅用户明确要求先审后做时设 reviewRequired；后置人工验收不触发待审。不要把「批准前不实施」写成长期约束；同一计划正式批准后，原范围内不逐项重批，独立的只读或禁写限制仍有效。`,
      '共同约束写入顶层 constraints，单项约束写入 task。files 默认供定位，明确的隔离和权限边界仍有效。身份由运行时绑定，不得套用旧回合结果。优先复用当前状态，缺 checkpoint 来源时按需一次 status(detail=full) 取任务记忆 observations[].id 与 revision。',
      'checkpoint 仅保存进展。当前执行角色满足验收后 complete，verification 如实记录检查，后置验收列为待办。受阻或用户明确要求暂停、准备交接时，对未完成任务 block。已执行操作结果未知时保留 outcomeUnknown，核对副作用并由用户通过确认入口授权重试。',
      '修订队列用 request-replan，插入目标由 architect 用 request-goal。规划新目标时用 retainTaskIds 保留全部原有待办任务。依赖优先，新目标不抢占在途工具。',
    ],
    parameters: taskWorkflowParameters,
    renderCall(args, theme) {
      const action = typeof args.action === 'string' ? args.action : '...'
      const taskCount = Array.isArray(args.tasks) ? ` · ${args.tasks.length} 个任务` : ''
      return new Text(theme.fg('toolTitle', theme.bold('工作流请求 ')) + theme.fg('muted', `${action}${taskCount}`), 0, 0)
    },
    renderResult(result, { expanded }, theme, context) {
      const firstContent = result.content[0]
      const contentText = firstContent?.type === 'text' ? firstContent.text : ''
      if (context.isError)
        return renderWorkflowOperationFailure(contentText, theme)
      const presentation = workflowPresentationFromDetails(result.details)
      if (presentation.ok)
        return renderWorkflowPresentation(presentation.value, expanded, theme)
      if (!expanded && (result.details as { checkpointSaved?: boolean } | undefined)?.checkpointSaved === true) {
        return new Text('任务记忆已保存；任务未暂停', 0, 0)
      }

      const details = result.details as import('../runtime-state.ts').WorkflowState | undefined
      if (!details || !Array.isArray(details.tasks)) {
        return new Text(contentText || '工作流已更新', 0, 0)
      }
      const statusView = createWorkflowStatusView(details, {
        workflowDispatchInFlight: false,
      })
      if (details.status === 'paused') {
        return renderWorkflowPauseResult(
          createWorkflowPauseView(details),
          expanded,
          theme,
          formatWorkflowStatusText(statusView),
        )
      }
      return new Text(contentText || '工作流已更新', 0, 0)
    },
    executionMode: 'sequential',
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      function finish(result: Awaited<ReturnType<typeof workflowActions.runTaskWorkflowAction>>) {
        if (params.action === 'complete' && !result.terminate)
          prepareDelivery(_toolCallId)
        if (params.action !== 'status' || signal?.aborted)
          return result
        const polling = observeStatusPolling(_toolCallId, ctx, params)
        if (!polling.stop)
          return result
        const text = '等待状态未发生变化，已结束本回合的重复状态轮询。工作流状态保持不变，未恢复、完成或重试任务；请按已有状态说明处理阻塞或恢复问题。'
        if (polling.firstStop) {
          runtimeState.traceHandoff?.(ctx, 'workflow.status_polling_stopped', { toolCallId: _toolCallId, code: polling.code })
          try {
            ctx.ui.notify(text, 'warning')
          }
          catch {}
        }
        return { ...result, content: [...result.content, { type: 'text' as const, text }], details: { ...(result.details as Record<string, unknown>), statusPolling: { code: polling.code, stopped: true } }, terminate: true }
      }
      try {
        const stopped = userControl.guardToolCall({ toolName: 'task_workflow', input: params })
        if (stopped)
          return { content: [{ type: 'text', text: stopped.reason }], details: { ok: false, code: 'WORKFLOW_USER_STOPPED' }, terminate: true }
        if (signal?.aborted || runtimeState.workflowRestoreError)
          return finish(await workflowActions.runTaskWorkflowAction(params, signal, ctx))
        const guard = roleRecovery.guardToolCall({ toolName: 'task_workflow', input: params })
        if (guard && (params.action === 'retry' || params.action === 'replan' || runtimeState.roleRecoveryPending || runtimeState.roleRecoveryPersistenceFailed)) {
          // Preserve the workflow execute boundary's existing recovery error category.
          const code = guard.code === 'ROLE_RECOVERY_REQUIRED' ? 'WORKFLOW_EXECUTION_NOT_AUTHORIZED' : guard.code
          throw Object.assign(new Error(guard.message), { code })
        }
        let bound: typeof params
        try {
          bound = workflowBinding.bind(_toolCallId, params, ctx)
        }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'WORKFLOW_RUN_BINDING_MISSING')
            throw error
          return finish(await workflowActions.runTaskWorkflowAction(params, signal, ctx))
        }
        return finish(await workflowActions.runTaskWorkflowAction(bound, signal, ctx))
      }
      catch (error) {
        const value = error as { code?: unknown, message?: unknown }
        const code = typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code) ? value.code : 'WORKFLOW_ACTION_REJECTED'
        runtimeState.traceHandoff?.(ctx, 'workflow.action_rejected', { toolCallId: _toolCallId, action: params.action, code, errorHash: fingerprint(value?.message) })
        const rejection = observeRejection({ toolName: 'task_workflow', toolCallId: _toolCallId, action: params.action, code }, ctx)
        if (rejection.stop) {
          if (!rejection.reviewOnly)
            userControl.suspend(ctx, 'repeated-rejection')
          runtimeState.traceHandoff?.(ctx, 'workflow.rejection_stopped', { toolCallId: _toolCallId, code: rejection.code })
          return { content: [{ type: 'text', text: '同一身份的工作流动作已连续被拒绝，自动续跑已停止；未恢复、完成或重试任务。原错误码：' + code }], details: { ok: false, code, rejectionStopped: true }, terminate: true }
        }
        throw error
      }
    },
  })
}
