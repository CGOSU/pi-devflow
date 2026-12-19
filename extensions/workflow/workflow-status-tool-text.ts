import { attentionHeading, issueReference } from './workflow-attention.ts'
import type { ExtensionRuntimeState } from '../runtime-state.ts'
import type { TaskMemoryView } from './task-memory-runtime.ts'
import { createCurrentWorkflowStatusView, type WorkflowStatusView } from './workflow-status-view.ts'
import { formatWorkflowStatusText, workflowIdentityLines, workflowStatusActivityLabel } from './workflow-status-renderer.ts'
import { nextWorkflowAction } from './workflow-action-policy.ts'
import { taskMemoryScope, type TaskObservation } from '../../src/task-memory.ts'
import { TASK_MEMORY_LIMITS } from '../../src/task-memory-protocol.ts'
import { ARCHIVE_LIMIT, EDGE_BYTES, PREVIEW_THRESHOLD } from '../../src/observation-text.ts'

function excerpt(text: string | undefined, limit = 400) {
  if (text === undefined)
    return '未记录'
  return text.length <= limit ? text : text.slice(0, limit) + '…（摘要省略，完整内容见 detail=full）'
}

function progressLine(view: Extract<WorkflowStatusView, { kind: 'workflow' }>) {
  return `状态：${view.status} · 阶段：${workflowStatusActivityLabel(view.activity)} · 已完成 ${view.progress.completed}/${view.progress.total}`
}

/** Automatic dispatch sends the assigned task separately. Keep review and recovery receipts complete. */
export function workflowPlanToolSummary(view: WorkflowStatusView) {
  if (view.kind !== 'workflow' || view.activity !== 'waiting-dispatch'
    || view.pendingRevision || view.pauseCode || view.pause.blockedTasks.length
    || view.progressDiagnosis?.status === 'suspected-loop')
    return
  return [
    progressLine(view),
    ...workflowIdentityLines(view),
    ...(view.pause.attention ?? []).map(issueReference),
    '需要核对完整计划时用 task_workflow(action="status", detail="full")。',
  ].join('\n')
}

type SourceRow = Pick<TaskObservation, 'id' | 'toolName' | 'outcome'> & { summary?: string }

function sourceExcerpt(source: TaskObservation, edge: number) {
  const output = source.toolName === 'codemode'
    ? source.summary.replace(/^Script completed\nWall time [\d.]+ seconds\nOutput:\s*/, '')
    : source.summary
  const text = Array.from(output.replace(/\s+/g, ' ').trim())
  return text.length > edge * 2 ? text.slice(0, edge).join('') + '…' + text.slice(-edge).join('') : text.join('')
}

/** A lookup during execution must not replace recovery advice or a targeted evidence read. */
export function workflowSourceIndex(view: WorkflowStatusView, taskMemory?: TaskMemoryView, previewHead?: Buffer) {
  const memory = taskMemory?.memory
  if (view.kind !== 'workflow' || view.activity !== 'executing' || !view.identity.handoff
    || !memory || taskMemory.status !== 'available' || taskMemory.evidence?.length
    || taskMemoryScope(view.identity.handoff) !== taskMemoryScope(memory.identity))
    return

  const tail = previewHead !== undefined
  if (tail && (view.pendingRevision || view.recovery || view.pause.attention?.length || view.progressDiagnosis?.status === 'suspected-loop'))
    return
  const budget = tail ? EDGE_BYTES : PREVIEW_THRESHOLD
  const { revision, identity: { taskId } } = memory
  const sources = tail ? memory.observations.slice(-TASK_MEMORY_LIMITS.evidencePerRequest) : memory.observations
  const observations: SourceRow[] = sources.map(({ id, toolName, outcome }) => ({ id, toolName, outcome }))
  const identity = tail ? `当前任务结果身份 JSON（complete/block）：${JSON.stringify(view.identity.handoff)}` : ''
  const guidance = tail
    ? `历史来源可含旧尝试，成功不代表验收或授权。已有有效 ID 可直接提交，核对用 status(evidenceIds)。仅按需 checkpoint，expectedMemoryRevision=${revision}。`
    : '本任务历史来源可含旧尝试，仅供定位。工具成功不代表验收或授权。原文用 status(evidenceIds) 核对，完整状态见 detail=full。'
  const render = () => [
    ...(view.pendingRevision ? ['已有待重规划方向，须先按当前验收完成或如实 block，再由调度器处理。'] : []),
    ...(previewHead && !previewHead.includes(identity) ? [identity] : []),
    guidance,
    JSON.stringify({ revision, taskId, observations, omittedObservations: memory.omittedObservations + memory.observations.length - observations.length }),
  ].join('\n')
  // Drop whole rows only if the IDs themselves would force an archive lookup.
  while (observations.length && Buffer.byteLength(render()) > budget)
    observations.shift()
  if (tail && !observations.length)
    return
  // Include excerpts for up to one batch of recent results.
  for (let offset = 1; offset <= Math.min(observations.length, TASK_MEMORY_LIMITS.evidencePerRequest); offset++) {
    const row = observations[observations.length - offset]
    row.summary = sourceExcerpt(memory.observations[memory.observations.length - offset], tail ? 20 : 48)
    if (Buffer.byteLength(render()) > budget) {
      delete row.summary
      break
    }
  }
  return render()
}

// Put the index inside the existing preview window at creation time. Replaying
// an archived status must never consult live memory or change its prefix.
export function withStatusSources(text: string, view: WorkflowStatusView, memory?: TaskMemoryView) {
  const bytes = Buffer.byteLength(text)
  if (bytes <= PREVIEW_THRESHOLD || bytes >= ARCHIVE_LIMIT)
    return text
  const head = Buffer.from(text.slice(0, EDGE_BYTES)).subarray(0, EDGE_BYTES)
  const index = workflowSourceIndex(view, memory, head)
  return index && bytes + 1 + Buffer.byteLength(index) <= ARCHIVE_LIMIT ? text + '\n' + index : text
}

/** Model-facing observation: full histories stay in the explicit detail response and UI. */
export function workflowStatusToolSummary(state: ExtensionRuntimeState, memory?: TaskMemoryView, view = createCurrentWorkflowStatusView(state)) {
  const workflow = state.workflowState
  const fullHint = '完整规划、任务历史与身份：task_workflow(action="status", detail="full")；真实来源可用 evidenceIds 定向读取。'
  if (!workflow || view.kind !== 'workflow')
    return formatWorkflowStatusText(view)
  const step = nextWorkflowAction(state)
  const current = workflow.tasks.find(task => task.id === workflow.currentTaskId)
  const blocked = workflow.tasks.filter(task => task.status === 'blocked')
  const unknown = workflow.tasks.filter(task => task.outcomeUnknown)
  const outstanding = view.pause.attention ?? []
  const visible = view.activity === 'completed' || view.activity === 'paused' ? outstanding.slice(0, 8) : []
  const lines = [
    progressLine(view),
    ...(outstanding.length ? [attentionHeading(outstanding)] : []),
    ...visible.map(issueReference),
    ...(visible.length && visible.length < outstanding.length ? [`另有 ${outstanding.length - visible.length} 项待核对，完整清单见 detail=full。`] : []),
    `目标：${excerpt(workflow.plan.summary)}`,
    ...workflowIdentityLines(view),
    ...(current ? [`当前任务：${current.id} · ${current.role} · ${excerpt(current.task)}`] : []),
    ...(!current && step.taskId && step.requiredRole ? [`待调度任务：${step.taskId} · ${step.requiredRole}（尚无执行身份）`] : []),
    ...(view.recovery ? [`执行阻断：${view.recovery.code} · ${excerpt(view.recovery.message)}`] : []),
    ...(workflow.pauseReason ? [`暂停类别：${workflow.pauseReason}`] : []),
    ...(view.taskPauseReason ? [`暂停原因：${excerpt(view.taskPauseReason)}`] : []),
    ...blocked.slice(0, 3).map(task => `阻塞任务：${task.id} · ${excerpt(task.blockReason ?? '原因未记录', 240)}`),
    ...(blocked.length > 3 ? [`另有 ${blocked.length - 3} 个阻塞任务，完整原因见 detail=full。`] : []),
    ...(unknown.length ? [`结果未知：${unknown.length} 项（${unknown.slice(0, 4).map(task => task.id).join('、')}${unknown.length > 4 ? '等' : ''}）；必须核对副作用，不得自动重放。`] : []),
    ...(workflow.pendingRevision ? [`待重规划：${workflow.pendingRevision.revisionId} · ${excerpt(workflow.pendingRevision.direction)}`] : []),
    `下一步：${step.nextAction}`,
  ]
  if (memory?.status === 'unavailable')
    lines.push('任务记忆不可用：' + excerpt(memory.reason ?? '来源不可确认') + '；不得据此重跑副作用。')
  else if (memory?.memory) {
    lines.push(`任务记忆：${memory.memory.identity.taskId} · expectedMemoryRevision=${memory.memory.revision} · 历史观察不是当前验证或执行授权。`)
    if (memory.memory.checkpoint) {
      lines.push('检查点：' + excerpt(memory.memory.checkpoint.step), '记忆中的下一步：' + excerpt(memory.memory.checkpoint.nextStep))
    }
  }
  lines.push(fullHint)
  return lines.join('\n')
}
