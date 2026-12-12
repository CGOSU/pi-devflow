import { assessWorkflowTasks, recordedIssues, type DeliveryIssue } from '../../src/workflow-assessment.ts'
import type { WorkflowTask } from '../../src/workflow-types.ts'
import type { ReportTheme } from '../report-theme.ts'
import type { WorkflowCompletionTaskView } from './workflow-completion-view.ts'

export type Attention = {
  kind: DeliveryIssue['kind']
  id?: string
  text: string
}

export function brief(text: string, limit = 72) {
  const characters = Array.from(text.replace(/\s+/gu, ' ').trim())
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : characters.join('')
}

export function formatIssue(issue: DeliveryIssue): Attention {
  const { kind } = issue
  switch (kind) {
    case 'failed':
    case 'pending': {
      const { check, id } = issue
      const label = (check.sourceSessionId ? '历史' : '') + (kind === 'failed' ? '失败' : '未执行')
      return { kind, id, text: `[${label}] ${brief(check.check)} · ${brief(check.details, 40)}` }
    }
    case 'follow-up': return { kind, id: issue.id, text: '[待处理] ' + issue.text }
    case 'historical': return { kind, text: '[历史未判定] ' + brief(issue.text) }
    case 'unknown': return { kind, text: `[结果未知] ${brief(issue.text)}，请核对副作用，禁止重放` }
    case 'blocked': return { kind, text: '[阻塞] ' + brief(issue.text) }
    case 'missing': return { kind, text: '[未记录验证] ' + brief(issue.text) }
    case 'imported': return { kind, text: '[仅有历史验证] ' + brief(issue.text) + '，当前会话未验证' }
  }
}

// Older tool results already grouped the records by status. Do not infer status from their wording.
export function completionAttention(task: WorkflowCompletionTaskView): Attention[] {
  if (task.attention !== undefined)
    return task.attention
  return [
    ...recordedIssues({ ...task, verification: undefined }).map(formatIssue).filter(item => item.kind !== 'missing' || !task.verification.length),
    ...task.verificationFailures.map(text => ({ kind: 'failed' as const, text })),
    ...task.verificationPending.map(text => ({ kind: 'pending' as const, text })),
    ...task.verificationUnclassified.map(text => ({ kind: 'historical' as const, text })),
  ]
}

export function numberedAttention(items: Attention[], index: number) {
  return items.map(item => ({ ...item, text: `任务 ${index + 1} · ${item.text.replace(/\s+/gu, ' ').trim()}` }))
}

export function priorTaskAttention(tasks: WorkflowTask[], includeBlocked: boolean, assessments = assessWorkflowTasks(tasks)) {
  return tasks.flatMap((task, index) =>
    task.status === 'completed' || task.status === 'superseded' || (includeBlocked && task.status === 'blocked')
      ? numberedAttention(assessments[task.id].issues.map(formatIssue), index)
      : [])
}

export function issueReference(item: Attention) {
  return item.id ? item.text + ' · issueId=' + item.id : item.text
}

export function attentionColor(item: Attention) {
  return item.kind === 'failed' || item.kind === 'unknown' ? 'error' : 'warning'
}

export function attentionLines(items: Attention[], theme?: ReportTheme) {
  return items.map(item => theme ? theme.fg(attentionColor(item), item.text) : item.text)
}

export function attentionHeading(items: Attention[]) {
  const count = (kind: Attention['kind']) => items.filter(item => item.kind === kind).length
  const counts = [
    ['项待处理', count('follow-up')],
    ['项验证失败', count('failed')],
    ['项验证未执行', count('pending')],
    ['项历史验证未判定', count('historical')],
    ['项任务仅有历史验证', count('imported')],
    ['项任务未记录验证', count('missing')],
    ['项阻塞记录待核对', count('blocked')],
    ['项任务结果未知，禁止重放', count('unknown')],
  ] as const
  const warnings = counts.filter(([, count]) => count > 0).map(([label, count]) => `${count}${label}`)
  return `需注意：${warnings.join('；')}`
}
