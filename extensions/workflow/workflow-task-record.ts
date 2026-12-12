import type { TaskAssessment } from '../../src/workflow-assessment.ts'
import type { WorkflowTask } from '../../src/workflow-types.ts'
import { formatWorkflowVerification } from '../../src/workflow-verification.ts'
import { brief, formatIssue, issueReference } from './workflow-attention.ts'

export function resolutionHistory(assessment: TaskAssessment, includeSubject = true) {
  return assessment.resolved.map(({ issue, taskId, verificationIndex }) => {
    const subject = 'check' in issue ? issue.check.check : issue.text
    const label = includeSubject ? `${subject}（${issue.id}）` : issue.id
    return `已解决：${label} · 任务 ${taskId} 第 ${verificationIndex} 项验证`
  })
}

// Change sources are audit references. Only explicitly declared sources can be read by a dependency.
export function deliveryDetails(record: WorkflowTask['delivery']) {
  if (!record)
    return []
  return [
    ...(record.changes ?? []).map(item => `编辑记录：${item.path} · 来源 ${item.sourceId}`),
    ...(record.omittedChanges ? [`另有 ${record.omittedChanges} 个文件未列出`] : []),
    ...(record.receipts ?? []).map(item => `关键回执：${item.summary} · 来源 ${item.evidenceId}`),
    ...(record.resolutions ?? []).map(item => `解决记录：${item.issueId} · 验证 ${item.verificationIndex} · 来源 ${item.evidenceId}`),
  ]
}

export function dependencyRecord(task: WorkflowTask, evidenceIds: string[], assessment: TaskAssessment) {
  const record = task.delivery
  const passed = (task.verification ?? []).filter(item => typeof item !== 'string' && item.status === 'passed')
  const changes = record?.changes?.map(item => item.path) ?? []
  const sources = new Set(evidenceIds)
  return [
    `- ${task.id}：${brief(task.completionSummary ?? '已完成', 512)}`,
    ...(task.implementationRationale ? ['取舍：' + brief(task.implementationRationale, 256)] : []),
    ...(changes.length ? ['编辑记录：' + brief(changes.join('、'), 512)] : []),
    ...(record?.omittedChanges ? [`另有 ${record.omittedChanges} 个文件未列出`] : []),
    ...(record?.receipts ?? []).map((item) => {
      const available = sources.delete(item.evidenceId)
      return '关键回执：' + item.summary + (available ? ' · 来源 ' + item.evidenceId : '')
    }),
    ...(passed.length ? ['历史检查：' + brief(passed.map(formatWorkflowVerification).join('；'), 512)] : []),
    ...assessment.issues.map(formatIssue).map(issueReference),
    ...(sources.size ? ['历史验证来源 ID：' + [...sources].join(', ')] : []),
    ...(evidenceIds.length ? ['可用 status(evidenceIds) 按需核对历史原文，不证明当前版本或授权重放。'] : []),
  ].join('\n  ')
}
