import { Text } from '@earendil-works/pi-tui'
import type { ReportTheme } from '../report-theme.ts'
import type {
  CompletionDuration,
  WorkflowCompletionTaskView,
  WorkflowCompletionView,
  WorkflowTaskCompletionView,
} from './workflow-completion-view.ts'
import { formatWorkflowDuration, formatWorkflowTimestamp } from './workflow-view-format.ts'
import { attentionColor, attentionHeading, attentionLines, brief, completionAttention, numberedAttention } from './workflow-attention.ts'
import { deliveryDetails } from './workflow-task-record.ts'

const TASK_DURATION_UNAVAILABLE = '不可用（历史任务未记录有效的开始时间）'

function durationText(duration: CompletionDuration, unavailableText: string) {
  return formatWorkflowDuration(
    duration.kind === 'available' ? duration.milliseconds : undefined,
    unavailableText,
  )
}

function verificationWarnings(task: WorkflowCompletionTaskView) {
  return [
    ...(task.verificationFailures.length ? ['验证未通过：' + task.verificationFailures.join('；')] : []),
    ...(task.verificationPending.length ? ['验证未执行：' + task.verificationPending.join('；')] : []),
    ...(task.verificationUnclassified.length ? ['历史验证未判定：' + task.verificationUnclassified.join('；')] : []),
  ]
}

function taskDeliveryLines(task: WorkflowCompletionTaskView) {
  return [
    ...deliveryDetails(task.delivery),
    ...completionAttention(task).filter(item => item.kind === 'follow-up').map(item => item.text),
    ...task.resolved ?? [],
  ]
}

function taskReportLines(task: WorkflowCompletionTaskView) {
  return [
    `ID：${task.id}`,
    `内容：${task.task}`,
    `摘要：${task.completionSummary ?? '无'}`,
    `实现原因：${task.implementationRationale ?? '无'}`,
    ...taskDeliveryLines(task),
    `状态：${task.status}${task.blockReason ? `；阻塞：${task.blockReason}` : ''}`,
    ...(task.outcomeUnknown ? ['副作用结果未知，禁止重放'] : []),
    ...(task.verification.length ? task.verification.map(item => `验证记录：${item}`) : ['验证：未记录，不代表验证通过']),
  ]
}

/** Concise user-facing text; the full tool result remains available through the detailed renderer. */
function taskSummary(view: WorkflowTaskCompletionView, theme?: ReportTheme) {
  return [
    `已完成：${brief(view.task.task, 48)}`,
    ...attentionLines(completionAttention(view.task), theme),
    ...(view.task.completionSummary ? [`结果：${brief(view.task.completionSummary, 72)}`] : []),
  ]
}

/** Full tool text preserves completion data for the model and for expanded inspection. */
export function formatWorkflowTaskCompletionText(view: WorkflowTaskCompletionView) {
  return [
    '任务完成报告',
    '',
    '1. 任务',
    `   - ID：${view.task.id}`,
    `   - 内容：${view.task.task}`,
    '',
    '2. 完成情况',
    `   - 摘要：${view.task.completionSummary ?? '无'}`,
    `   - 实现原因：${view.task.implementationRationale ?? '无'}`,
    ...taskDeliveryLines(view.task).map(line => '   - ' + line),
    '',
    '3. 执行结果',
    `   - 耗时：${durationText(view.duration, TASK_DURATION_UNAVAILABLE)}`,
    ...verificationWarnings(view.task).map(warning => '   - ' + warning),
  ].join('\n')
}

export function formatWorkflowCompletionTimingLines(view: WorkflowCompletionView) {
  return [
    `开始时间：${formatWorkflowTimestamp(view.startedAt, '不可用（工作流未记录有效的开始时间）')}`,
    `结束时间：${formatWorkflowTimestamp(view.completedAt, '不可用（工作流未记录有效的结束时间）')}`,
    `总耗时：${durationText(view.duration, '不可用（工作流缺少有效的起止时间或暂停计时记录）')}${view.duration.kind === 'available' ? '（不含暂停）' : ''}`,
  ]
}

function workflowAttention(view: WorkflowCompletionView) {
  return view.tasks.flatMap((task, index) => numberedAttention(completionAttention(task), index))
}

type ReportLine = { text: string, color?: 'warning' | 'error' | 'accent' | 'muted' }

export function completionReportLines(view: WorkflowCompletionView): ReportLine[] {
  const finalResult = view.finalTask?.completionSummary ?? view.finalTask?.task
  const items = workflowAttention(view)
  const lines: ReportLine[] = [{ text: `工作流完成 · ${view.progress.completed}/${view.progress.total} · ${brief(view.summary, 48)}`, color: 'accent' }]
  if (items.length) {
    lines.push({ text: attentionHeading(items), color: 'warning' })
    for (const item of items)
      lines.push({ text: item.text, color: attentionColor(item) })
  }
  lines.push({ text: '结果：' + (finalResult ? brief(finalResult, 80) : '未记录最终结果') })
  for (const text of formatWorkflowCompletionTimingLines(view))
    lines.push({ text, color: 'muted' })
  return lines
}

export function formatWorkflowCompletionSummaryText(view: WorkflowCompletionView, theme?: ReportTheme) {
  return completionReportLines(view).map(({ text, color }) => theme && color ? theme.fg(color, text) : text).join('\n')
}

/** Shared recorded basis for model reports, expanded inspection, and deterministic delivery. */
export function formatWorkflowCompletionText(view: WorkflowCompletionView) {
  const items = workflowAttention(view)
  return [
    '工作流完成报告',
    `目标：${view.summary}`,
    `已完成任务：${view.progress.completed}/${view.progress.total}`,
    ...(view.finalTask ? [`最终结果：${view.finalTask.completionSummary ?? view.finalTask.task}`] : []),
    ...formatWorkflowCompletionTimingLines(view),
    `状态：${view.status}`,
    ...(items.length ? [attentionHeading(items)] : []),
    `约束与限制：${view.constraints.join('；') || '未记录额外约束'}`,
    '',
    '任务结果：',
    ...view.tasks.flatMap(task => taskReportLines(task).map(line => `   - ${line}`)),
    '',
    '限制：以上仅依据已记录的事实；未记录的验证、提交及推送状态均未知，不能推断为成功。不会自动续跑或重放任务。',
  ].join('\n')
}

function section(theme: ReportTheme, text: string) {
  return theme.fg('accent', theme.bold(text))
}

export function renderWorkflowTaskCompletion(
  view: WorkflowTaskCompletionView,
  continuation: 'next-task' | 'awaiting-replan',
  theme: ReportTheme,
  expanded = false,
) {
  const continuationLine = continuation === 'awaiting-replan'
    ? theme.fg('warning', '当前任务已完成，等待重规划；不会启动旧的后续任务。')
    : theme.fg('muted', '下一任务将自动开始。')
  if (expanded) {
    return new Text([
      section(theme, '◆ 任务完成详情'),
      theme.fg('text', formatWorkflowTaskCompletionText(view)),
      continuationLine,
    ].join('\n'), 0, 0)
  }
  const [heading, ...summaryLines] = taskSummary(view, theme)
  return new Text([
    section(theme, '◆ ' + heading),
    ...summaryLines,
    continuationLine,
  ].join('\n'), 0, 0)
}

export function renderWorkflowCompletion(view: WorkflowCompletionView, theme: ReportTheme, expanded = false, isReportDisplayed?: (id: string) => boolean) {
  if (expanded) {
    return new Text([
      section(theme, '◆ 工作流完成详情'),
      theme.fg('text', formatWorkflowCompletionText(view)),
    ].join('\n'), 0, 0)
  }
  const summary = new Text(formatWorkflowCompletionSummaryText(view, theme), 0, 0)
  const reportId = view.reportId
  if (!reportId || !isReportDisplayed)
    return summary
  const items = workflowAttention(view)
  const notice = items.length ? ` · 需注意：${items.length}项` : ''
  const compact = new Text(theme.fg(items.length ? 'warning' : 'accent', `工作流完成 · ${view.progress.completed}/${view.progress.total}${notice} · 展开查看详情`), 0, 0)
  // Pi creates the tool component before the final message and may keep it through later redraws.
  return {
    render(width: number) {
      return (isReportDisplayed(reportId) ? compact : summary).render(width)
    },
    invalidate() {
      compact.invalidate()
      summary.invalidate()
    },
  }
}
