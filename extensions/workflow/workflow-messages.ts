import { assessWorkflowTasks } from '../../src/workflow-assessment.ts'
import { formatIssue, issueReference } from './workflow-attention.ts'
import { notifyWorkflow } from './workflow-store.ts'
import type { DispatchOutcome } from './dispatch-outcome.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { dependencyRecord } from './workflow-task-record.ts'
import { ARCHITECT_ALLOWED_ACTIONS_TEXT } from '../role/architect-boundary.ts'
import { architectReadGuidance } from '../role/architect-permissions.ts'
import {
  getWorkflowTask,
  markWorkflowTaskOutcomeUnknown,
  sameWorkflowHandoffIdentity,
  sameWorkflowReplanIdentity,
  workflowHandoffIdentity,
  workflowReplanIdentity,
} from '../../src/workflow.ts'
import type {
  RuntimeStateView,
  WorkflowHandoffIdentity,
  WorkflowReplanIdentity,
  WorkflowState,
} from '../runtime-state.ts'
import { textOf } from '../runtime-state.ts'
import { transitionWorkflowDispatch } from '../../src/workflow-orchestrator.ts'
import { handoffSnapshotPrompt } from '../handoff-snapshot.ts'
import { nextWorkflowAction } from './workflow-action-policy.ts'

function architectRuntimeGuidance(pi: ExtensionAPI, state: RuntimeStateView, ctx?: ExtensionContext) {
  const queries = architectReadGuidance(pi, state, ctx, 'handoff')
  return `architect 负责分析、决策和规划。独立调查可交 docs-commit。${queries}顶层可调用 switch_role 及 task_workflow 的 ${ARCHITECT_ALLOWED_ACTIONS_TEXT}。不执行项目代码、不连接 MCP、不写入、不提交执行任务结果。禁用原生 codemode。恢复、停止和未知结果保护仍优先。`
}

function taskGuidance(role: string, pi: ExtensionAPI, state: RuntimeStateView) {
  if (role === 'architect') {
    return [
      architectRuntimeGuidance(pi, state),
      '禁用 browser、shell/bash、edit/write、init_project、subtask、agent_message、mcpScript 和未知工具。',
      '用 request-goal 插入目标，replan 提交新增任务并显式保留原有待办。修改原任务走 request-replan。',
    ]
  }
  return [
    role === 'docs-commit' ? '交接取证事实与风险，不改代码，不代替 architect 决策。仅在明确要求 Git 验收或统一收尾时执行 Git 收尾。' : '',
    '范围已知的独立只读查询尽量同轮合并，逐项保留来源和失败。有依赖或写入时分步。子任务默认不做整项 Git 收尾。仅为归属、冲突、验收或提交按需刷新 Git 状态，勿沿用过期 diff 或为报告重复全仓检查。',
    '按最新运行状态处理改计划与疑问。缺权限、凭据或授权时直接 block。不中断写操作，不重放未知副作用。准备交接时 block 并保留未知结果，回合结束后由用户运行 /devflow fresh 核验。',
    '验收通过后直接 complete，无需查身份或版本。摘要只写交付和位置，理由只写关键取舍，各用短句。验证在 verification 逐项写一次，验收要求不得省略。check 用短名和范围，除非要求，不抄长命令或测试清单。status 如实填，details 必须保留已知的真实退出码、验收关键结果和数值、验证限制及失败或未跑原因。receipts 用短标签定位关键证据，不复述验证。receipts.evidenceId 直接取本任务可分享的成功回执末尾“来源ID=”后的值，已有有效 ID 就不再为此查状态、回查归档或重跑工具。followUps 只列非验证待办。按需 checkpoint。仅缺所需来源或 checkpoint 缺 revision 时查一次 status(detail=sources)，核对 observations[].id 和 outcome。',
  ]
}

export type WorkflowMessageDependencies = {
  pi: ExtensionAPI
  dependencyEvidenceIds?: (ctx: ExtensionContext, taskId: string) => string[]
  setInternalContinuationPending: (value: boolean) => void
  persistWorkflowState: (next: WorkflowState, ctx: ExtensionContext) => WorkflowState
}

export function createWorkflowMessages(
  // Sending never touches the dispatch lock; the scheduling call that holds it releases it.
  state: RuntimeStateView,
  deps: WorkflowMessageDependencies,
) {
  function workflowTaskPrompt(taskId: string, note?: string, ctx?: ExtensionContext) {
    const workflowState = state.workflowState
    if (!workflowState)
      throw new Error('当前没有活动工作流')
    const task = getWorkflowTask(workflowState, taskId)
    if (!task)
      throw new Error(`工作流任务不存在：${taskId}`)
    const identity = workflowHandoffIdentity(workflowState)
    if (!identity || identity.taskId !== taskId)
      throw new Error(`任务 ${taskId} 缺少活动交接身份`)
    const assessments = assessWorkflowTasks(workflowState.tasks)
    const dependencyIds = new Set(task.dependsOn)
    const completed = workflowState.tasks
      .filter(item => item.status === 'completed' && dependencyIds.has(item.id))
      .map((item) => {
        const sources = item.verificationEvidenceIds ?? (ctx && deps.dependencyEvidenceIds?.(ctx, item.id))
        return dependencyRecord(item, sources ?? [], assessments[item.id])
      })

    return [
      '[PI-INIT 自动任务工作流]',
      `工作流目标：${workflowState.plan.summary}`,
      workflowState.plan.constraints.length > 0 ? `架构约束：\n${workflowState.plan.constraints.map(item => `- ${item}`).join('\n')}` : '',
      completed.length > 0 ? `当前任务直接依赖成果：\n${completed.join('\n')}` : '',
      task.dependsOn.some(id => assessments[id]?.issues.some(issue => issue.id))
        ? '仅在本任务范围内实际解决遗留事项后，用 complete.resolutions 关联 issueId、本次通过项和成功来源。未解决项自动保留，不要重复登记。'
        : '',
      task.goalId ? `目标归属与约束（同一执行队列）：${JSON.stringify(workflowState.goals?.find(goal => goal.id === task.goalId))}` : '',
      `队列优先级：${task.priority ?? 0}；先满足依赖，再比较优先级。`,
      `当前任务（${task.id}，角色 ${task.role}）：${task.task}`,
      '以本次派发和最新运行状态为准，身份由运行时绑定，不手填。复用有效调查，仅补查变化或缺口。历史记录不授予权限或证明本次验收。',
      `定位与预估涉及的文件或目录：${task.files.join(', ')}`,
      `验收标准：\n${task.acceptanceCriteria.map(item => `- ${item}`).join('\n')}`,
      '限本任务，files 供定位，可补直接关联文件。遵守隔离和权限限制，改变目标、验收、公共契约或硬边界前先重规划并确认。',
      '按风险验证，涉及视觉判断时看实际渲染。保留真实退出码，明确后置验收列入待办。',
      note ? `调度提示：${note}` : '',
      '讨论不改计划，父子目标只表归属，沿用同一队列。',
      ...taskGuidance(task.role, deps.pi, state),
    ].filter(Boolean).join('\n\n')
  }

  function sendWorkflowTaskMessage(
    ctx: ExtensionContext,
    taskId: string,
    note?: string,
    expectedIdentity?: WorkflowHandoffIdentity,
  ): DispatchOutcome {
    if (state.userStopRequested)
      return 'stopped'
    const current = state.workflowState
    const identity = current ? workflowHandoffIdentity(current) : undefined
    if (!current || current.currentTaskId !== taskId || !identity
      || (expectedIdentity && !sameWorkflowHandoffIdentity(identity, expectedIdentity))) {
      return 'stale'
    }
    const type = current.handoff?.phase === 'executing' ? 'task-reminder-requested' : 'task-dispatch-requested'
    const transition = transitionWorkflowDispatch(current, { type, identity }, Date.now())
    if (!transition.effects.length)
      return 'continuation-pending'
    const task = getWorkflowTask(current, taskId)
    if (!task)
      return 'stale'
    const firstDispatch = transition.state !== current
    let dispatchAttempted = false
    try {
      // The runtime section already carries the current action. A normal dispatch
      // supplies the task, dependencies and binding without a second snapshot.
      const step = nextWorkflowAction(state)
      const prompt = workflowTaskPrompt(taskId, note, ctx)
      const content = firstDispatch && step.action === 'finish-current-task' && step.taskId === taskId && !current.pendingRevision
        ? prompt
        : [handoffSnapshotPrompt(state, task.role), prompt].join('\n\n')
      if (firstDispatch) {
        deps.persistWorkflowState(transition.state, ctx)
      }
      deps.setInternalContinuationPending(true)
      dispatchAttempted = true
      deps.pi.sendMessage(
        {
          customType: firstDispatch ? WORKFLOW_TASK_MESSAGE_TYPE : 'pi-init-workflow-continuation',
          content,
          display: false,
          details: identity,
        },
        { triggerTurn: true },
      )
      if (firstDispatch && state.workflowState) {
        const queued = transitionWorkflowDispatch(state.workflowState, { type: 'task-queued', identity }, Date.now())
        if (queued.state !== state.workflowState)
          deps.persistWorkflowState(queued.state, ctx)
      }
      const latest = state.workflowState
      if (!latest || !sameWorkflowHandoffIdentity(workflowHandoffIdentity(latest), identity))
        return 'stale'
      if (firstDispatch && latest.handoff?.phase === 'executing')
        return 'already-started'
      return !firstDispatch || latest.handoff?.phase === 'queued' ? 'queued' : 'unknown'
    }
    catch (error) {
      deps.setInternalContinuationPending(false)
      const latest = state.workflowState
      const outcomeUnknown = firstDispatch && dispatchAttempted
        && latest?.handoff?.phase === 'dispatching'
        && latest.handoff.handoffId === identity.handoffId
      if (outcomeUnknown && latest) {
        const unknown = markWorkflowTaskOutcomeUnknown(latest, {
          taskId,
          reason: `派发任务消息后无法确认交接状态：${textOf(error)}`,
        })
        try {
          deps.persistWorkflowState(unknown, ctx)
        }
        catch (persistError) {
          notifyWorkflow(ctx, `任务 ${taskId} 的执行结果未知，且无法持久化暂停状态：${textOf(persistError)}；不会自动重放`, 'error')
        }
      }
      const failureMessage = outcomeUnknown
        ? `无法确认任务 ${taskId} 的交接结果；结果未知，不会自动重放。${textOf(error)}`
        : !dispatchAttempted
            ? `无法持久化任务 ${taskId} 的派发状态；任务消息尚未发送。${textOf(error)}`
            : `任务 ${taskId} 的状态已变化或提醒消息发送失败；未伪造完成或自动重放。${textOf(error)}`
      notifyWorkflow(ctx, failureMessage, 'error')
      return dispatchAttempted ? 'unknown' : 'failed'
    }
  }

  function workflowReplanPrompt(ctx?: ExtensionContext) {
    const workflow = state.workflowState
    const request = workflow?.pendingRevision
    if (!workflow || !request)
      throw new Error('当前没有待处理重规划')
    const assessments = assessWorkflowTasks(workflow.tasks)
    const dependencies = new Set(workflow.tasks.filter(task => task.status === 'pending').flatMap(task => task.dependsOn))
    const tasks = workflow.tasks
      .filter(task => (task.status !== 'completed' && task.status !== 'superseded') || dependencies.has(task.id))
      .map(task => ({
        id: task.id,
        task: task.task,
        status: task.status,
        dependsOn: task.dependsOn,
        completionSummary: task.completionSummary,
        implementationRationale: task.implementationRationale,
        verification: task.verification,
        ...(assessments[task.id].resolved.length ? { resolvedIssueIds: assessments[task.id].resolved.map(item => item.issue.id) } : {}),
        ...(task.delivery
          ? {
              changes: task.delivery.changes?.map(item => item.path),
              omittedChanges: task.delivery.omittedChanges,
              receipts: task.delivery.receipts?.map(item => item.summary),
            }
          : {}),
        outcomeUnknown: task.outcomeUnknown,
        blockReason: task.blockReason,
        ...(task.status === 'blocked' ? { role: task.role, files: task.files, acceptanceCriteria: task.acceptanceCriteria } : {}),
      }))
    const outstanding = workflow.tasks.flatMap(task => task.status === 'completed'
      ? assessments[task.id].issues.map(item => dependencies.has(task.id) ? issueReference(formatIssue(item)) : item.id ?? task.id + ' · ' + item.kind)
      : [])
    return [
      '[PI-INIT 工作流重规划]',
      architectRuntimeGuidance(deps.pi, state, ctx),
      '身份由运行时绑定，不把旧结果记到新身份下。工具被拒时只用获准的查询。',
      '当前计划：' + JSON.stringify(workflow.plan),
      '待处理方向：' + request.direction,
      ...(request.reviewRequired ? ['只按用户方向修订。提交后仍待用户审阅，不执行任务。'] : []),
      '已有任务与真实成果：' + JSON.stringify(tasks),
      ...(outstanding.length ? ['当前遗留事项（只列编号的条目可用 status(detail=full) 核对，需处理时让新任务直接依赖来源任务）：' + JSON.stringify(outstanding)] : []),
      request.kind === 'goal' ? '新目标插入同一队列，不建子工作流。用 retainTaskIds 显式保留所有有效的 pending 任务。' : '只调整后续计划，用 retainTaskIds 保留有效的 pending 任务，已完成成果自动保留。澄清受阻任务的疑问后，用新任务 ID 把结论和剩余工作交回原执行角色，保留既定验收并更新受影响的依赖。',
      request.kind === 'goal' ? '顶层 constraints 仅约束新目标，原计划约束继续有效。' : '共同约束不变就省略顶层 constraints。需要变更时传完整的新列表，仅明确撤销全部时传 []。',
      '关键疑问只补查缺失的事实。仍无法判断时向用户说明缺口及影响，等待答复，不猜测或派回同一疑问。方向明确后调用 task_workflow(action="replan", summary=..., tasks=[...], retainTaskIds=[...])。未知结果须先核对副作用，由用户明确确认，不自动重试。',
    ].join('\n\n')
  }

  function sendWorkflowReplanMessage(ctx: ExtensionContext, expectedIdentity?: WorkflowReplanIdentity): DispatchOutcome {
    if (state.userStopRequested)
      return 'stopped'
    const current = state.workflowState
    const continuation = current?.continuation
    const revision = current?.pendingRevision
    if (!current || current.status !== 'replanning' || !revision || continuation?.kind !== 'replan' || !continuation.handoffId)
      return 'stale'
    const identity = workflowReplanIdentity(current)
    if (!identity)
      return 'stale'
    if (expectedIdentity && !sameWorkflowReplanIdentity(identity, expectedIdentity))
      return 'stale'
    const transition = transitionWorkflowDispatch(current, { type: 'replan-dispatch-requested', identity }, Date.now())
    if (!transition.effects.length)
      return 'continuation-pending'
    let sending = false
    let sent = false
    try {
      const content = [handoffSnapshotPrompt(state, 'architect'), workflowReplanPrompt(ctx)].join('\n\n')
      deps.persistWorkflowState(transition.state, ctx)
      deps.setInternalContinuationPending(true)
      sending = true
      deps.pi.sendMessage(
        {
          customType: WORKFLOW_REPLAN_MESSAGE_TYPE,
          content,
          display: false,
          details: identity,
        },
        { triggerTurn: true },
      )
      sent = true
      const latest = state.workflowState
      if (latest) {
        const queued = transitionWorkflowDispatch(latest, { type: 'replan-queued', identity }, Date.now())
        if (queued.state !== latest)
          deps.persistWorkflowState(queued.state, ctx)
      }
      if (!sameWorkflowReplanIdentity(workflowReplanIdentity(state.workflowState), identity))
        return 'stale'
      return state.workflowState?.continuation?.kind === 'replan' && state.workflowState.continuation.phase === 'queued' ? 'queued' : 'unknown'
    }
    catch (error) {
      deps.setInternalContinuationPending(false)
      // 只有发送这一步本身抛错才退回；消息已发出、仅 queued 持久化失败时保持 dispatching，不重放。
      if (sending && !sent)
        rollbackReplanDispatch(ctx, identity, error)
      else notifyWorkflow(ctx, `无法确认架构重规划交接：${textOf(error)}；不会伪造派发成功`, 'error')
      return sent ? 'unknown' : 'failed'
    }
  }

  function rollbackReplanDispatch(ctx: ExtensionContext, identity: WorkflowReplanIdentity, error: unknown) {
    const latest = state.workflowState
    const rolled = latest ? transitionWorkflowDispatch(latest, { type: 'replan-dispatch-failed', identity }, Date.now()) : undefined
    if (!latest || !rolled || rolled.state === latest) {
      notifyWorkflow(ctx, `架构重规划消息发送失败：${textOf(error)}；交接状态已变化，未改动当前状态。`, 'error')
      return
    }
    try {
      deps.persistWorkflowState(rolled.state, ctx)
      notifyWorkflow(ctx, `架构重规划消息发送失败：${textOf(error)}；已退回待派发并更换交接身份，下次自动调度时会重新发送。`, 'warning')
    }
    catch (persistError) {
      notifyWorkflow(ctx, `架构重规划消息发送失败：${textOf(error)}；退回状态未能保存（${textOf(persistError)}），请 /reload 后由恢复流程重置重规划交接。`, 'error')
    }
  }

  return {
    workflowTaskPrompt,
    sendWorkflowTaskMessage,
    workflowReplanPrompt,
    sendWorkflowReplanMessage,
  }
}

export type WorkflowMessages = ReturnType<typeof createWorkflowMessages>
