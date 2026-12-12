import type { WorkflowTask } from '../../src/workflow-types.ts'
import type { ReportTheme } from '../report-theme.ts'
import type { WorkflowCompletionTaskView } from './workflow-completion-view.ts'

export type Attention = {
  kind: 'failed' | 'pending' | 'unknown' | 'missing' | 'historical' | 'blocked' | 'imported' | 'follow-up'
  text: string
}

export function brief(text: string, limit = 72) {
  const characters = Array.from(text.replace(/\s+/gu, ' ').trim())
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : characters.join('')
}

export function taskAttention(task: Pick<WorkflowTask, 'outcomeUnknown' | 'blockReason' | 'task' | 'verification' | 'status' | 'delivery'>): Attention[] {
  const items: Attention[] = []
  if (task.outcomeUnknown)
    items.push({ kind: 'unknown', text: `[结果未知] ${brief(task.task)}，请核对副作用，禁止重放` })
  if (task.blockReason)
    items.push({ kind: 'blocked', text: '[阻塞] ' + brief(task.blockReason) })
  if (task.status !== 'completed')
    return items
  for (const text of task.delivery?.followUps ?? [])
    items.push({ kind: 'follow-up', text: '[待处理] ' + text })
  if (!task.verification?.length)
    items.push({ kind: 'missing', text: '[未记录验证] ' + brief(task.task) })
  else if (task.verification.every(check => typeof check !== 'string' && check.sourceSessionId && check.status === 'passed'))
    items.push({ kind: 'imported', text: '[仅有历史验证] ' + brief(task.task) + '，当前会话未验证' })
  for (const check of task.verification ?? []) {
    if (typeof check === 'string') {
      items.push({ kind: 'historical', text: '[历史未判定] ' + brief(check) })
      continue
    }
    if (check.status === 'passed')
      continue
    const failed = check.status === 'failed'
    const label = (check.sourceSessionId ? '历史' : '') + (failed ? '失败' : '未执行')
    items.push({ kind: failed ? 'failed' : 'pending', text: `[${label}] ${brief(check.check)} · ${brief(check.details, 40)}` })
  }
  return items
}

// Older tool results already grouped the records by status. Do not infer status from their wording.
export function completionAttention(task: WorkflowCompletionTaskView): Attention[] {
  if (task.attention?.length)
    return task.attention
  return [
    ...taskAttention({ ...task, verification: undefined }).filter(item => item.kind !== 'missing' || !task.verification.length),
    ...task.verificationFailures.map(text => ({ kind: 'failed' as const, text })),
    ...task.verificationPending.map(text => ({ kind: 'pending' as const, text })),
    ...task.verificationUnclassified.map(text => ({ kind: 'historical' as const, text })),
  ]
}

export function numberedAttention(items: Attention[], index: number) {
  return items.map(item => ({ ...item, text: `任务 ${index + 1} · ${item.text.replace(/\s+/gu, ' ').trim()}` }))
}

export function priorTaskAttention(tasks: WorkflowTask[], includeBlocked: boolean) {
  return tasks.flatMap((task, index) =>
    task.status === 'completed' || task.status === 'superseded' || (includeBlocked && task.status === 'blocked')
      ? numberedAttention(taskAttention(task), index)
      : [])
}

export function attentionColor(item: Attention) {
  return item.kind === 'failed' || item.kind === 'unknown' ? 'error' : 'warning'
}

export function attentionLines(items: Attention[], theme?: ReportTheme) {
  return items.map(item => theme ? theme.fg(attentionColor(item), item.text) : item.text)
}
