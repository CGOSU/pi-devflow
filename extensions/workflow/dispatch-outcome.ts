export const dispatchFeedback = {
  'queued': '交接消息已排队，等待执行。',
  'waiting': '当前未派发，请核对工作流状态与恢复提示。',
  'stopped': '会话已停止，未派发。',
  'stale': '现场已失效，请核对当前工作流状态。',
  'failed': '本次调度失败，请核对工作流状态与错误提示。',
  'unknown': '交接结果未知，请先核对副作用，不要重复派发。',
  'blocked-by-compaction': '工作流仍在等待上下文压缩，不会并发启动任务。',
  'continuation-pending': '交接已在处理中，未重复派发。',
  'already-started': '当前任务已真实启动，未重复派发。',
  'dispatch-in-flight': '任务交接仍在进行，未重复派发。',
}

export type DispatchOutcome = keyof typeof dispatchFeedback
