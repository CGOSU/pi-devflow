import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { WORKFLOW_RECOMMENDED_TASKS } from '../../src/workflow.ts'
import { isRecord } from '../../src/value-guards.ts'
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
import { renderWorkflowOperationFailure, renderWorkflowPresentation } from './workflow-result-renderer.ts'
import { workflowPresentationFromDetails } from './workflow-presentation.ts'
import { createWorkflowStatusView } from './workflow-status-view.ts'
import { renderWorkflowStatusResult } from './workflow-status-renderer.ts'
import { parseTaskMemory } from '../../src/task-memory.ts'
import { taskMemoryText, type TaskMemoryView } from './task-memory-runtime.ts'

export function registerWorkflowTool(pi: ExtensionAPI, runtimeState: ExtensionRuntimeState, dependencies: {
  prepareLoadout: ToolDefinition['prepareLoadout']
  workflowActions: Pick<ReturnType<typeof createWorkflowActions>, 'runTaskWorkflowAction'>
  roleRecovery: Pick<ReturnType<typeof createRoleRecovery>, 'guardToolCall'>
  workflowBinding: Pick<ReturnType<typeof createWorkflowToolBinding>, 'bind'>
  userControl: Pick<ReturnType<typeof createWorkflowUserControl>, 'guardToolCall' | 'suspend'>
  observeStatusPolling: ReturnType<typeof createWorkflowStatusPollingGuard>['observe']
  observeRejection: ReturnType<typeof createRepeatedRejectionGuard>['observe']
  prepareDelivery: ReturnType<typeof createWorkflowDelivery>['prepare']
  isReportDisplayed: ReturnType<typeof createWorkflowDelivery>['isReportDisplayed']
}) {
  const { workflowActions, roleRecovery, workflowBinding, userControl, observeStatusPolling, observeRejection, prepareDelivery } = dependencies
  pi.registerTool<typeof taskWorkflowParameters>({
    name: 'task_workflow',
    label: 'Task Workflow',
    exposure: 'model-only',
    prepareLoadout: dependencies.prepareLoadout,
    description: `Manage sequential tasks at the top level. Aim for ${WORKFLOW_RECOMMENDED_TASKS} tasks when appropriate. Verified completion advances the queue automatically.`,
    promptSnippet: 'Plan, inspect or advance a sequential workflow',
    promptGuidelines: [
      `architect 在本工具只可用 ${ARCHITECT_ALLOWED_ACTIONS_TEXT}。仅 architect 可 plan/replan，执行任务交非 architect。按可验收交付物拆分，写明 task、acceptanceCriteria 和依赖。auto 下两项以内确需持久调度时在 plan 设 orchestration=required，off 仍拒绝。只要方案时不派发实现。仅用户明确要求先审后做时设 reviewRequired；后置人工验收不触发待审。不要把「批准前不实施」写成长期约束；同一计划正式批准后，原范围内不逐项重批，独立的只读或禁写限制仍有效。`,
      '共同约束写入顶层 constraints，单项约束写入 task。files 默认供定位，明确的隔离和权限边界仍有效。身份由运行时绑定，不填写旧身份。缺来源时用 status(detail=sources) 查 observations[].id 与 revision，不为取 ID 读完整历史。',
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
        return renderWorkflowPresentation(presentation.value, expanded, theme, dependencies.isReportDisplayed)
      const checkpoint = result.details as { checkpointSaved?: boolean, taskMemory?: TaskMemoryView } | undefined
      if (checkpoint?.checkpointSaved === true) {
        if (!expanded)
          return new Text('任务记忆已保存；任务未暂停', 0, 0)
        // Older receipts already include the memory in the model-visible text.
        const parsed = parseTaskMemory(checkpoint.taskMemory?.memory)
        if (parsed.ok && !contentText.includes('[任务工作记忆')) {
          const history = taskMemoryText({ status: 'available', memory: parsed.value, applicability: checkpoint.taskMemory?.applicability })
          return new Text(contentText + '\n' + history, 0, 0)
        }
      }

      const details = result.details as import('../runtime-state.ts').WorkflowState | undefined
      if (details?.status !== 'paused' || !Array.isArray(details.tasks)) {
        return new Text(contentText || '工作流已更新', 0, 0)
      }
      const statusView = createWorkflowStatusView(details, {
        workflowDispatchInFlight: false,
      })
      return renderWorkflowStatusResult(statusView, expanded, theme)
    },
    executionMode: 'sequential',
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      function finish(result: Awaited<ReturnType<typeof workflowActions.runTaskWorkflowAction>>) {
        if (params.action === 'complete' && !result.terminate) {
          const presentation = workflowPresentationFromDetails(result.details)
          const view = presentation.ok && presentation.value.kind === 'workflow-completion' ? presentation.value.view : undefined
          const reportId = prepareDelivery(_toolCallId, view?.finalTask?.id)
          if (reportId && view)
            view.reportId = reportId
          // Only turn_end can opt back into a model explanation after seeing
          // the complete, persisted tool batch and the actual request usage.
          if (reportId)
            return { ...result, terminate: true }
        }
        if (params.action !== 'status' || signal?.aborted)
          return result
        const polling = observeStatusPolling(_toolCallId, ctx, params, isRecord(result.details) ? result.details.taskMemory : undefined)
        if (!polling.stop) {
          if ('hint' in polling && polling.hint)
            return { ...result, content: [...result.content, { type: 'text' as const, text: '重复查询没有获得新信息。请使用已有结果继续任务，缺少证据时定向核对来源，确有阻塞时说明原因。' }] }
          return result
        }
        const text = 'executing' in polling
          ? '反复查询未获得新信息，已结束本轮轮询。当前任务未完成，请依据已有结果继续推进。'
          : '等待状态未发生变化，已结束本回合的重复状态轮询。工作流状态保持不变，未恢复、完成或重试任务；请按已有状态说明处理阻塞或恢复问题。'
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
        const rejection = observeRejection({ toolName: 'task_workflow', toolCallId: _toolCallId, action: params.action, code, error }, ctx)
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
