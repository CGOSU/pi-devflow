import type { ReportTheme } from '../report-theme.ts'
import { attentionLines, brief } from './workflow-attention.ts'
import type { WorkflowPauseAction, WorkflowPauseBlock, WorkflowPauseView } from './workflow-pause-view.ts'

export function formatWorkflowPauseStep(step: WorkflowPauseAction): string {
  switch (step.kind) {
    case 'verify-external-effects':
      return '先核对是否已产生外部副作用。'
    case 'retry-task':
      return step.confirmUnknownOutcome
        ? `核对后显式执行 /devflow workflow retry ${step.taskId} --confirm-unknown-outcome。`
        : `解决阻塞原因后执行 /devflow workflow retry ${step.taskId}。`
    case 'replan':
      return step.route === 'task_workflow'
        ? '如果需求或方案已改变，请让架构师通过 task_workflow(action="replan") 重规划。'
        : '如果需求或方案已改变，请让架构师重规划。'
    case 'fresh-session':
      return '由用户执行 /devflow workflow fresh 确认新会话交接或完成待核对导入。'
    case 'resume':
      return '审阅后执行 /devflow workflow resume。'
  }
}

export function formatWorkflowPauseBlockLines(view: WorkflowPauseView): string[] {
  return view.blockedTasks.flatMap(task => [
    `阻塞任务：${task.taskId}`,
    `暂停原因：${task.reason}`,
    '恢复建议：',
    ...(view.reason.kind === 'session-handoff'
      ? ['  请先核对会话交接结果。']
      : task.recoverySteps.map((step, index) => `  ${index + 1}. ${formatWorkflowPauseStep(step)}`)),
  ])
}

function blockAction(task: WorkflowPauseBlock) {
  const unknown = task.recoverySteps.some(step => step.kind === 'verify-external-effects')
  return (unknown ? '请你核对 · ' : '请你处理 · ') + task.reason
}

export function pauseActionLine(view: WorkflowPauseView) {
  if (view.blockedTasks.length && view.reason.kind !== 'session-handoff')
    return blockAction(view.blockedTasks[0])
  switch (view.reason.code) {
    case 'architecture-review':
      return '请你审阅计划 · ' + (view.planSummary ? brief(view.planSummary) : '确认是否按当前计划执行')
    case 'session-handoff-review':
      return '请你选择 · 在新会话继续，或留在当前会话'
    case 'session-handoff-imported':
      return '请你核对 · 在当前会话确认导入的任务'
    case 'session-transfer-pending':
      return '请你核对 · 旧队列已冻结，先查看目标会话的交接结果'
    case 'child-result-review':
      return '请你核实子流程结果，再返回审阅'
    case 'handoff-outcome-unknown':
    case 'legacy-execution-outcome-unknown':
      return '请你核对 · 结果未知，先核对是否已产生外部副作用，禁止重放'
    default:
      return view.reason.text
  }
}

export function pauseActionLines(view: WorkflowPauseView, theme?: ReportTheme) {
  const lines: string[] = []
  const add = (text: string, color: 'warning' | 'error' | 'text', bold = false) => {
    lines.push(theme ? theme.fg(color, bold ? theme.bold(text) : text) : text)
  }
  if (view.blockedTasks.length && view.reason.kind !== 'session-handoff') {
    for (const task of view.blockedTasks) {
      const [question, ...context] = blockAction(task).split('\n')
      add(question, 'warning', true)
      for (const line of context) {
        if (!line.trimStart().startsWith('依据：'))
          add(line, 'text')
      }
      for (const step of task.recoverySteps) {
        if (step.kind === 'verify-external-effects')
          add('先核对是否已产生外部副作用，未核实前禁止重放。', 'error')
        if (step.kind === 'retry-task') {
          const command = '/devflow workflow retry ' + step.taskId
          add(step.confirmUnknownOutcome ? '确认可重试后  ' + command + ' --confirm-unknown-outcome' : '解决后重试  ' + command, 'text')
        }
      }
    }
  }
  else {
    const action = pauseActionLine(view)
    add(action, 'warning', true)
    for (const step of view.recoverySteps) {
      if (step.kind === 'fresh-session')
        add((view.reason.code === 'session-handoff-imported' ? '确认导入' : '新会话') + '  /devflow workflow fresh', 'text')
      if (step.kind === 'resume' && !action.includes('/devflow workflow resume'))
        add((view.reason.kind === 'session-handoff' ? '当前会话' : '确认后继续') + '  /devflow workflow resume', 'text')
    }
    if (view.reason.kind === 'architecture-review')
      add('需要修改  回复「重规划：修改要求」', 'text')
  }
  return lines
}

export function pauseSummaryLines(view: WorkflowPauseView, theme?: ReportTheme) {
  const lines = pauseActionLines(view, theme)
  if (view.attention?.length) {
    const label = '之前任务仍待核对'
    lines.push(theme ? theme.fg('accent', theme.bold(label)) : label, ...attentionLines(view.attention, theme))
  }
  return lines
}

export function formatWorkflowPauseSummary(view: WorkflowPauseView): string {
  return [`⏸ 工作流已暂停 · 已完成 ${view.progress.completed}/${view.progress.total}`, ...pauseSummaryLines(view)].join('\n')
}
