import type { WorkflowTask, WorkflowVerification } from './workflow-types.ts'
import { workflowError } from './workflow-validation.ts'

export type DeliveryIssue
  = | { kind: 'failed' | 'pending', id: string, check: WorkflowVerification }
    | { kind: 'follow-up', id: string, text: string }
    | { kind: 'historical' | 'blocked' | 'missing' | 'unknown' | 'imported', id?: undefined, text: string }

export type TaskAssessment = {
  issues: DeliveryIssue[]
  accepted: boolean
  resolved: { issue: DeliveryIssue, taskId: string, verificationIndex: number }[]
}

// Completed records are immutable. Use their original, one-based positions, never queue order or names.
type RecordedTask = Pick<WorkflowTask, 'id' | 'task' | 'status' | 'outcomeUnknown' | 'blockReason' | 'verification' | 'delivery'>

function originalIssues(task: RecordedTask): DeliveryIssue[] {
  const issues: DeliveryIssue[] = []
  if (task.outcomeUnknown)
    issues.push({ kind: 'unknown', text: task.task })
  if (task.blockReason)
    issues.push({ kind: 'blocked', text: task.blockReason })
  if (task.status !== 'completed')
    return issues
  task.delivery?.followUps?.forEach((text, index) => issues.push({ kind: 'follow-up', id: task.id + ':follow-up:' + (index + 1), text }))
  if (!task.verification?.length)
    issues.push({ kind: 'missing', text: task.task })
  task.verification?.forEach((check, index) => {
    if (typeof check === 'string')
      issues.push({ kind: 'historical', text: check })
    else if (check.status !== 'passed')
      issues.push({ kind: check.status === 'failed' ? 'failed' : 'pending', id: task.id + ':check:' + (index + 1), check })
  })
  return issues
}

export function recordedIssues(task: RecordedTask, issues = originalIssues(task), rechecked = false) {
  if (task.status === 'completed' && !rechecked
    && task.verification?.length && task.verification.every(check => typeof check !== 'string' && check.sourceSessionId)
    && !issues.some(issue => 'check' in issue))
    return [...issues, { kind: 'imported' as const, text: task.task }]
  return issues
}

/** Resolve immutable facts once for the entire queue. Progress and execution authority stay independent. */
export function assessWorkflowTasks(tasks: WorkflowTask[]) {
  const byTask: Record<string, TaskAssessment> = Object.create(null)
  const open = new Map<string, { task: WorkflowTask, issue: DeliveryIssue }>()
  const rechecked = new Set<string>()
  for (const task of tasks) {
    const issues = originalIssues(task)
    byTask[task.id] = { issues, accepted: false, resolved: [] }
    for (const issue of issues) {
      if (issue.id)
        open.set(issue.id, { task, issue })
    }
  }
  for (const task of tasks) {
    for (const { issueId, verificationIndex, evidenceId } of task.delivery?.resolutions ?? []) {
      const entry = open.get(issueId)
      const check = task.verification?.[verificationIndex - 1]
      if (!entry || entry.task.id === task.id || !task.dependsOn.includes(entry.task.id) || task.status !== 'completed')
        throw workflowError('WORKFLOW_DELIVERY_INVALID', '只能解决已完成直接依赖中尚未解决的事项：' + issueId)
      if (!check || typeof check === 'string' || check.status !== 'passed')
        throw workflowError('WORKFLOW_DELIVERY_INVALID', '解决事项须指向本任务通过的验证序号：' + issueId)
      // Fresh imports remove readable source IDs and mark checks historical. Keep the audit trail only.
      if (check.sourceSessionId) {
        if (task.verificationEvidenceIds || [task, entry.task].some(item => item.verification?.some(record => typeof record !== 'string' && !record.sourceSessionId)))
          throw workflowError('WORKFLOW_DELIVERY_INVALID', '历史验证不能解决本次交付事项：' + issueId)
      }
      else {
        if (!task.verificationEvidenceIds?.includes(evidenceId))
          throw workflowError('WORKFLOW_DELIVERY_INVALID', '解决事项须引用本任务通过 evidenceIds 或 receipts 核对的成功来源：' + issueId)
        if (entry.issue.kind !== 'follow-up')
          rechecked.add(entry.task.id)
      }
      open.delete(issueId)
      byTask[entry.task.id].resolved.push({ issue: entry.issue, taskId: task.id, verificationIndex })
    }
  }
  for (const task of tasks) {
    const result = byTask[task.id]
    if (task.status !== 'completed')
      continue
    const remaining = result.issues.filter(issue => !issue.id || open.has(issue.id))
    result.issues = recordedIssues(task, remaining, rechecked.has(task.id))
    result.accepted = !result.issues.length
  }
  return byTask
}
