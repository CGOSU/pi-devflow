import type { WorkflowTask } from '../../src/workflow-types.ts'
import { formatWorkflowVerification } from '../../src/workflow-verification.ts'
import { brief, taskAttention } from './workflow-attention.ts'

// Change sources are audit references. Only explicitly declared sources can be read by a dependency.
export function deliveryDetails(record: WorkflowTask['delivery'], { includeFollowUps = true } = {}) {
  if (!record)
    return []
  return [
    ...(record.changes ?? []).map(item => `编辑记录：${item.path} · 来源 ${item.sourceId}`),
    ...(record.omittedChanges ? [`另有 ${record.omittedChanges} 个文件未列出`] : []),
    ...(record.receipts ?? []).map(item => `关键回执：${item.summary} · 来源 ${item.evidenceId}`),
    ...(includeFollowUps ? record.followUps ?? [] : []).map(item => `待处理：${item}`),
  ]
}

export function dependencyRecord(task: WorkflowTask, evidenceIds: string[]) {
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
    ...taskAttention(task).map(item => item.text),
    ...(sources.size ? ['历史验证来源 ID：' + [...sources].join(', ')] : []),
    ...(evidenceIds.length ? ['可用 status(evidenceIds) 按需核对历史原文，不证明当前版本或授权重放。'] : []),
  ].join('\n  ')
}
