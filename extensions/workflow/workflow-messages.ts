import { notifyWorkflow } from './workflow-store.ts'
import type { DispatchOutcome } from './dispatch-outcome.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE, WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { formatWorkflowVerification } from '../../src/workflow-verification.ts'
import { ARCHITECT_ALLOWED_ACTIONS_TEXT } from '../role/architect-boundary.ts'
import { ARCHITECT_CODEMODE, architectDirectQueries, hasArchitectCodemode } from '../role/architect-permissions.ts'
import { replanForExtendedReads } from './workflow-action-policy.ts'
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

const GENERIC_TASK_TOOL_GUIDANCE = '遵循职责与安全边界，只修改当前任务范围。普通可逆工程细节自主处理并记录必要假设。关键疑问阻塞执行时，按运行时下一步交 architect 判断。权限、凭据或必要授权缺失时直接 block 并说明。复用仍有效的调查和验证，如实报告结果，不重放未知副作用。'

function architectRuntimeGuidance(allowedToolsText: string) {
  return `architect 负责分析、决策、规划和安排。当前决策需要时仅可用 ${allowedToolsText} 本地只读补查。顶层可调用 switch_role 及 task_workflow 的 ${ARCHITECT_ALLOWED_ACTIONS_TEXT}。复用已有调查，独立调查可交 docs-commit。不执行项目代码、不连接 MCP、不写入、不提交执行任务结果。恢复、停止和未知结果保护仍优先。`
}

function taskRoleGuidance(role: string, allowedToolsText: string) {
  if (role === 'architect')
    return architectRuntimeGuidance(allowedToolsText)
  const gitBoundary = '这是工作流子任务，不默认等同于整流程 Git 收尾；只为当前任务需要的改动归属、冲突、验收或真实提交检查最新 Git 状态，不为 complete 或填报告例行重复全仓 git status/git diff。已有归属和验证结论可交接，但编辑、共享工作区变化或提交前仍须必要刷新，不缓存旧 diff 冒充当前结果。'
  if (role === 'docs-commit') {
    return 'docs-commit 负责取证和文档/Git 收尾；交接事实与风险，不替 architect 做关键决策，也不修改代码。当前任务为取证或普通文档时不自动开展 Git 收尾；只有明确的 Git 验收或统一收尾任务才执行。' + gitBoundary
  }
  return gitBoundary
}

function taskToolGuidance(role: string, allowedToolsText: string) {
  return role === 'architect'
    ? `${architectRuntimeGuidance(allowedToolsText)} 不得调用 browser、shell/bash、codemode、edit/write、init_project、subtask、agent_message、MCP/mcpScript 或任何未知工具。`
    : GENERIC_TASK_TOOL_GUIDANCE
}

function taskDirectionGuidance(role: string) {
  return '新目标只改变共享队列中的优先级与依赖，父子关系仅表达目标归属，不新建运行栈或自动恢复旧位置。讨论不修改计划。' + (role === 'architect' ? '用 request-goal 显式安排目标，replan 提交新增任务并明确保留原有待执行任务；需修改原任务则走 request-replan。' : '当前任务在安全边界完成或正式上报阻塞后才重新调度；不要强行中断写操作，未知副作用不得自动重试。')
}

function taskCompletionGuidance(role: string, allowedToolsText: string) {
  if (role === 'architect')
    return architectRuntimeGuidance(allowedToolsText)
  return 'checkpoint 按需保存进展，任务仍在执行。复用有效来源和当前 revision，缺来源时用一次 status(detail=full) 取 observations[].id 和 revision。满足当前验收后调用 complete，填写 completionSummary、implementationRationale 和 verification。evidenceIds 可引用本任务成功工具结果，直接依赖的历史验证仅供参考。受阻或用户要求暂停、准备交接时调用 block，保留未知结果。工具与回合结束后由用户运行 /devflow fresh 核验交接条件。'
}

export type WorkflowMessageDependencies = {
  pi: ExtensionAPI
  setInternalContinuationPending: (value: boolean) => void
  persistWorkflowState: (next: WorkflowState, ctx: ExtensionContext) => WorkflowState
}

export function createWorkflowMessages(
  // Sending never touches the dispatch lock; the scheduling call that holds it releases it.
  state: RuntimeStateView,
  deps: WorkflowMessageDependencies,
) {
  function workflowTaskPrompt(taskId: string, note?: string) {
    const workflowState = state.workflowState
    if (!workflowState)
      throw new Error('当前没有活动工作流')
    const task = getWorkflowTask(workflowState, taskId)
    if (!task)
      throw new Error(`工作流任务不存在：${taskId}`)
    const identity = workflowHandoffIdentity(workflowState)
    if (!identity || identity.taskId !== taskId)
      throw new Error(`任务 ${taskId} 缺少活动交接身份`)
    const dependencyIds = new Set(task.dependsOn)
    const completed = workflowState.tasks
      .filter(item => item.status === 'completed' && dependencyIds.has(item.id))
      .map(item => `- ${item.id}: ${item.completionSummary ?? '已完成'}${item.implementationRationale ? `；取舍：${item.implementationRationale}` : ''}${(item.verification ?? []).length ? `；验证：${(item.verification ?? []).map(formatWorkflowVerification).join('；')}` : ''}${item.verificationEvidenceIds?.length ? `；历史验证来源ID（status可读，不证明当前版本）：${item.verificationEvidenceIds.join(', ')}` : ''}`)

    const allowedToolsText = task.role === 'architect' ? architectDirectQueries(deps.pi) : ''
    return [
      '[PI-INIT 自动任务工作流]',
      `工作流目标：${workflowState.plan.summary}`,
      workflowState.plan.constraints.length > 0 ? `架构约束：\n${workflowState.plan.constraints.map(item => `- ${item}`).join('\n')}` : '',
      completed.length > 0 ? `当前任务直接依赖成果：\n${completed.join('\n')}` : '',
      task.goalId ? `目标归属与约束（同一执行队列）：${JSON.stringify(workflowState.goals?.find(goal => goal.id === task.goalId))}` : '',
      `队列优先级：${task.priority ?? 0}；先满足依赖，再比较优先级。`,
      `当前任务（${task.id}，角色 ${task.role}）：${task.task}`,
      `当前任务：${task.id}。本轮派发身份由运行时绑定，不要手填身份或套用旧回合结果。`,
      `定位与预估涉及的文件或目录：${task.files.join(', ')}`,
      `验收标准：\n${task.acceptanceCriteria.map(item => `- ${item}`).join('\n')}`,
      taskRoleGuidance(task.role, allowedToolsText),
      'files 供定位，可补齐本任务直接关联的文件。遵守明确的范围、隔离和权限限制。需改变目标、验收、公共契约或硬边界时先重规划并确认。',
      '按上述验收条件和风险验证，涉及视觉判断时查看实际渲染。保留被验证命令的真实退出码，明确后置的人工或系统验收列入待办。',
      note ? `调度提示：${note}` : '',
      taskToolGuidance(task.role, allowedToolsText),
      taskDirectionGuidance(task.role),
      taskCompletionGuidance(task.role, allowedToolsText),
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
      const content = [handoffSnapshotPrompt(state, task.role), workflowTaskPrompt(taskId, note)].join('\n\n')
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
    const dependencies = new Set(workflow.tasks.filter(task => task.status === 'pending').flatMap(task => task.dependsOn))
    const tasks = workflow.tasks
      .filter(task => (task.status !== 'completed' && task.status !== 'superseded') || dependencies.has(task.id))
      .map(task => ({
        id: task.id,
        task: task.task,
        status: task.status,
        dependsOn: task.dependsOn,
        completionSummary: task.completionSummary,
        verification: task.verification,
        outcomeUnknown: task.outcomeUnknown,
        blockReason: task.blockReason,
        ...(task.status === 'blocked' ? { role: task.role, files: task.files, acceptanceCriteria: task.acceptanceCriteria } : {}),
      }))
    const inspecting = replanForExtendedReads(state)
    const allowedToolsText = architectDirectQueries(deps.pi, !inspecting)
    return [
      '[PI-INIT 工作流重规划]',
      architectRuntimeGuidance(allowedToolsText),
      ...(inspecting && ctx?.isProjectTrusted() && hasArchitectCodemode(deps.pi)
        ? [`批量读取和筛选请用 ${ARCHITECT_CODEMODE}，用 ALL_TOOLS 查看脚本可用的查询。禁止原生 codemode。工具被拒时改用获准的查询，已有足够依据就直接提交 replan。`]
        : []),
      '本轮身份由运行时绑定，不将旧结果换成新身份。',
      '当前计划：' + JSON.stringify(workflow.plan),
      '待处理方向：' + request.direction,
      ...(request.reviewRequired ? ['只按用户方向提交修订计划。提交后仍待用户审阅，不执行任务；已有信息够用时不要重复调查。'] : []),
      '已有任务与真实成果：' + JSON.stringify(tasks),
      request.kind === 'goal' ? '目标插入仍使用同一队列，显式retainTaskIds保留所有仍有效的pending任务；目标分组不是子工作流。' : '只修改未完成的后续计划；用retainTaskIds保留仍有效的pending任务，已完成成果自动保留。对因疑问受阻的任务，问题解决后用新任务 ID 把结论和剩余工作交回原执行角色，保留既定验收并调整受影响的依赖。',
      request.kind === 'goal' ? '顶层 constraints 仅约束新目标，原计划约束继续有效。' : '共同约束不变就省略顶层 constraints。需要变更时传完整的新列表，仅明确撤销全部时传 []。',
      '关键疑问先依据已有事实和必要的只读核对作判断。仍无法判断时向用户说明缺口及影响，等待答复，不猜测或派回同一疑问。方向明确后调用 task_workflow(action="replan", summary=..., tasks=[...], retainTaskIds=[...])。未知结果必须先核对副作用，由用户明确确认，不自动重试。',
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
