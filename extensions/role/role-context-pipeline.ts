import type { ContextEvent, ContextEventResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { roleLabel } from '../../src/roles.ts'
import { TASK_MEMORY_MESSAGE } from '../../src/task-memory-protocol.ts'
import { validateWorkflowHandoffIdentity } from '../../src/workflow.ts'
import { restoreSystemMessagePositions } from './context-system-messages.ts'
import { boundContextWindow, contextByteBudget } from './role-context-budget.ts'
import { historyBudget } from './role-context-history.ts'
import { isWaitingWorkflowBoundary } from './role-context-waiting.ts'
import { ROLE_RECOVERY_MESSAGE_TYPE } from './role-recovery.ts'
import { createRoleRecoveryHistory, RECOVERY_CONFIRMATION_TYPE } from './role-recovery-history.ts'
import type { RoleContextView } from './role-context-view.ts'
import { ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE } from './role-context-protocol.ts'
import { executingWorkflowTask, hasRecoveryGate, isWorkflowUnfinished, type RuntimeStateView } from '../runtime-state.ts'
import type { TaskMemoryRuntime } from '../workflow/task-memory-runtime.ts'
import { nextWorkflowAction } from '../workflow/workflow-action-policy.ts'
import { readWorkflowIdentityContext } from '../workflow/workflow-session-adapter.ts'

type RoleContextPipelineDependencies = {
  contextView?: RoleContextView['context']
  taskMemory?: Pick<TaskMemoryRuntime, 'suspend'>
  observeHistory?: (original: ContextEvent['messages'], projected: ContextEvent['messages'], handoffId?: string) => void
}

export function createRoleContextPipeline(
  pi: Pick<ExtensionAPI, 'on'>,
  state: RuntimeStateView,
  deps: RoleContextPipelineDependencies = {},
) {
  const preserveRecoveryHistory = createRoleRecoveryHistory(pi, state)
  function finalizeContext(
    result: ContextEventResult | undefined,
    event: ContextEvent,
    ctx: ExtensionContext,
    managedView: boolean,
  ) {
    const messages = result?.messages ?? event.messages
    const workflow = state.workflowState
    const unfinishedWorkflow = isWorkflowUnfinished(workflow) || Boolean(state.workflowRestoreError)
    // Ignore stale task-memory views left over from completed/cancelled workflows in ordinary sessions.
    const memory = unfinishedWorkflow || managedView
      ? messages.findLast(message => message.role === 'custom' && message.customType === TASK_MEMORY_MESSAGE)
      : undefined
    if (!result?.messages && !memory)
      return result
    const active = executingWorkflowTask(state)
    const liveTask = Boolean(active && !hasRecoveryGate(state) && !state.userStopRequested && !state.runtimeDisposed
      && validateWorkflowHandoffIdentity(active.workflow, active.handoff, readWorkflowIdentityContext(ctx)).ok)
    // Follow-ups after completion stay on the SDK token budget, even when old tool groups were omitted.
    const useSdkTokenBudget = (!unfinishedWorkflow && !managedView)
      || liveTask || workflow?.status === 'replanning' || isWaitingWorkflowBoundary(state)
    const summarizedIds = memory?.role === 'custom' ? (memory.details as { summarizedToolCallIds?: unknown } | undefined)?.summarizedToolCallIds : undefined
    const summarized = new Set(Array.isArray(summarizedIds) ? summarizedIds.filter((id): id is string => typeof id === 'string') : [])
    const { messages: projected, ...budget } = boundContextWindow(
      messages,
      useSdkTokenBudget ? null : contextByteBudget(ctx.model?.contextWindow),
      summarized,
    )
    if (memory && (!projected.includes(memory) || budget.overBudget))
      deps.taskMemory?.suspend(ctx)
    const diagnostic = messages.find(message => message.role === 'custom' && message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE)
    const code = diagnostic?.role === 'custom' ? (diagnostic.details as { code?: string } | undefined)?.code : undefined
    try {
      state.traceHandoff?.(ctx, 'context.projected', {
        mode: workflow?.status ?? 'recovery',
        reasonCode: code,
        ...budget,
        // Estimate the verified history for diagnostics only. Follow-ups still
        // belong to the SDK, including recent turns outside the workflow.
        ...(workflow?.status === 'completed' ? historyBudget(ctx.model, { messages: projected }) : undefined),
      })
    }
    catch {
      // Optional diagnostics must not replace the actual request projection with historical context.
    }
    return { ...result, messages: projected }
  }

  function context(event: ContextEvent, ctx: ExtensionContext, onContinuous?: () => void) {
    const status = state.workflowState?.status
    const view = state.roleRecoveryPending && status !== 'paused' && status !== 'completed' ? undefined : deps.contextView?.(event, ctx, onContinuous)
    const managedView = status !== 'completed' && Boolean(view?.messages)
    if (!state.roleRecoveryPending)
      return finalizeContext(view, event, ctx, managedView)
    const messages = (view?.messages ?? event.messages).filter((message) => {
      const candidate = message as { customType?: unknown }
      return candidate.customType !== ROLE_RECOVERY_MESSAGE_TYPE && candidate.customType !== RECOVERY_CONFIRMATION_TYPE
    })
    const activeRole = state.activeRole?.role ? roleLabel(state.activeRole.role) : '未知'
    const activeWorkflow = isWorkflowUnfinished(state.workflowState)
    const roleRecoveryAction = '需要执行前调用 switch_role(role=...) 并等待成功。'
    const recoveryToolGuidance = state.activeRole?.role === 'architect'
      ? `当前角色为 architect；${roleRecoveryAction} 在确认前不得读取文件、搜索、浏览、编辑、写入、执行 shell/test、初始化项目、协作或提交完成结果。无活动工作流且无需工具或新证据的简单问答可以直接回答，但不得把回答视为职责确认。`
      : `执行类工具仍被阻断；${roleRecoveryAction} 无活动工作流且无需工具或新证据的简单问答可以直接回答，但不得把回答视为职责确认。`
    messages.push({
      role: 'custom',
      customType: ROLE_RECOVERY_MESSAGE_TYPE,
      content: [
        '[PI-INIT 职责恢复门]',
        '上下文或会话已恢复；任务内容恢复不代表职责边界已经确认。',
        `扩展记录的上一个角色：${activeRole}（仅供参考，不要直接沿用）。`,
        activeWorkflow
          ? nextWorkflowAction(state).nextAction
          : '当前没有活动工作流；无需工具或新证据的简单问答可以直接回答，不要调用 task_workflow(action="status")，也不要把回答视为职责确认；需要执行任务前必须重新确认职责。',
        state.roleRecoveryPersistenceFailed
          ? '恢复门持久化失败：当前执行工具仍被阻断；不得继续或假设恢复已确认。'
          : '',
        recoveryToolGuidance,
      ].join('\n'),
      display: false,
      details: { activeRole: state.activeRole?.role },
      timestamp: Date.now(),
    } as ContextEvent['messages'][number])
    return finalizeContext({ messages }, event, ctx, managedView)
  }

  pi.on('context_with_system', (event, ctx) => {
    const conversation = event.messages.filter(message => message.role !== 'system')
    // An unchanged view alone need not be a verified same-model handoff.
    let continuous = false
    const result = context({ type: 'context', messages: conversation }, ctx, () => {
      continuous = true
    })
    deps.observeHistory?.(conversation, result?.messages ?? conversation, executingWorkflowTask(state)?.handoff.handoffId)
    // Ordinary context handlers make Pi collapse all system deltas into the request header.
    const projected = result?.messages
    const changed = projected && (projected.length !== conversation.length || projected.some((message, index) => message !== conversation[index]))
    const messages = preserveRecoveryHistory(changed ? restoreSystemMessagePositions(event.messages, projected) : event.messages, ctx, continuous && !changed)
    if (messages !== event.messages)
      return { messages }
  })

  return { context }
}
