import { assessWorkflowTasks, recordedIssues, type TaskAssessment } from '../../src/workflow-assessment.ts'
import { resolutionHistory } from './workflow-task-record.ts'
import {
  getWorkflowExecutionBounds,
  getWorkflowExecutionDuration,
  getWorkflowTaskDuration,
  workflowProgress,
} from '../../src/workflow.ts'
import { formatWorkflowVerification } from '../../src/workflow-verification.ts'
import type { WorkflowState, WorkflowTask } from '../../src/workflow-types.ts'
import { formatIssue, type Attention } from './workflow-attention.ts'

export type CompletionDuration
  = | { kind: 'available', milliseconds: number }
    | { kind: 'unavailable', reason: 'missing-or-invalid-time' }

export type WorkflowCompletionTaskView = {
  id: string
  task: string
  completionSummary?: string
  implementationRationale?: string
  status: WorkflowTask['status']
  blockReason?: string
  outcomeUnknown?: boolean
  verification: string[]
  resolved?: string[]
  delivery?: WorkflowTask['delivery']
  verificationFailures: string[]
  verificationPending: string[]
  verificationUnclassified: string[]
  attention?: Attention[]
}

export type WorkflowTaskCompletionView = {
  kind: 'task-completion'
  task: WorkflowCompletionTaskView
  duration: CompletionDuration
}

export type WorkflowCompletionView = {
  kind: 'workflow-completion'
  reportId?: string
  summary: string
  progress: { completed: number, total: number }
  status: WorkflowState['status']
  constraints: string[]
  tasks: WorkflowCompletionTaskView[]
  finalTask: WorkflowCompletionTaskView | undefined
  startedAt: number | undefined
  completedAt: number | undefined
  duration: CompletionDuration
}

function completionTaskView(task: WorkflowTask, assessment?: TaskAssessment): WorkflowCompletionTaskView {
  const issues = assessment?.issues ?? recordedIssues(task)
  return {
    id: task.id,
    task: task.task,
    ...(task.completionSummary !== undefined ? { completionSummary: task.completionSummary } : {}),
    ...(task.implementationRationale !== undefined ? { implementationRationale: task.implementationRationale } : {}),
    status: task.status,
    blockReason: task.blockReason,
    outcomeUnknown: task.outcomeUnknown,
    verification: (task.verification ?? []).map(formatWorkflowVerification),
    ...(assessment?.resolved.length ? { resolved: resolutionHistory(assessment) } : {}),
    ...(task.delivery ? { delivery: structuredClone(task.delivery) } : {}),
    verificationFailures: issues.flatMap(item => item.kind === 'failed' ? [formatWorkflowVerification(item.check)] : []),
    verificationPending: issues.flatMap(item => item.kind === 'pending' ? [formatWorkflowVerification(item.check)] : []),
    verificationUnclassified: issues.flatMap(item => item.kind === 'historical' ? [formatWorkflowVerification(item.text)] : []),
    attention: issues.map(formatIssue),
  }
}

function completionDuration(milliseconds: number | undefined): CompletionDuration {
  return milliseconds === undefined
    ? { kind: 'unavailable', reason: 'missing-or-invalid-time' }
    : { kind: 'available', milliseconds }
}

export function createWorkflowTaskCompletionView(task: WorkflowTask | undefined): WorkflowTaskCompletionView {
  if (!task)
    throw new Error('无法生成不存在的工作流任务完成报告')
  return {
    kind: 'task-completion',
    task: completionTaskView(task),
    duration: completionDuration(getWorkflowTaskDuration(task)),
  }
}

export function createWorkflowCompletionView(
  workflowState: WorkflowState,
  finalTask?: WorkflowTask,
): WorkflowCompletionView {
  const bounds = getWorkflowExecutionBounds(workflowState)
  const completedTask = finalTask ?? [...workflowState.tasks].reverse().find(task => task.status === 'completed')
  const progress = workflowProgress(workflowState)
  const assessments = assessWorkflowTasks(workflowState.tasks)
  const tasks = workflowState.tasks.map(task => completionTaskView(task, assessments[task.id]))
  return {
    kind: 'workflow-completion',
    summary: workflowState.plan.summary,
    progress: { completed: progress.completed, total: progress.total },
    status: workflowState.status,
    constraints: workflowState.plan.constraints,
    tasks,
    finalTask: tasks.find(task => task.id === completedTask?.id),
    startedAt: bounds.startedAt,
    completedAt: bounds.completedAt,
    duration: completionDuration(getWorkflowExecutionDuration(workflowState)),
  }
}
