// Synthetic payloads only. Never open or modify a Pi session.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { applyWorkflowReplan, completeWorkflowTask, createWorkflowState, getNextWorkflowTask, hydrateWorkflowState, markWorkflowTaskStarted, requestWorkflowReplan, setWorkflowHandoffPhase, startWorkflowTask } from '../src/workflow.ts'
import { createWorkflowCompletionView, createWorkflowTaskCompletionView } from '../extensions/workflow/workflow-completion-view.ts'
import { attachWorkflowPresentation } from '../extensions/workflow/workflow-presentation.ts'

function measure(size) {
  const snapshots = []
  const details = []
  const views = []
  const bytes = json => Buffer.byteLength(json)
  let now = 1700000000000
  const tasks = Array.from({ length: size }, (_, index) => ({
    id: `task-${index}`,
    task: `验证模块 ${index} 的运行状态`,
    files: [`src/module-${index}.ts`],
    acceptanceCriteria: ['成功和失败路径均通过回归'],
  }))
  function save(state) {
    snapshots.push(JSON.stringify(state))
    return state
  }
  let state = save(createWorkflowState({ summary: '本地合成队列', sessionId: 'sample', tasks }, now++))
  for (let i = 0; i < size; i++) {
    if (i && i % 6 === 0) {
      state = save(requestWorkflowReplan(state, { direction: '更新末项验收' }, now++))
      const pending = state.tasks.filter(task => task.status === 'pending')
      state = save(applyWorkflowReplan(state, {
        revisionId: state.pendingRevision.revisionId,
        summary: `调整 ${i}`,
        retainTaskIds: pending.slice(0, -1).map(task => task.id),
        tasks: [{ ...tasks.at(-1), id: `replacement-${i}`, acceptanceCriteria: [`补充第 ${i} 轮验证`] }],
      }, now++))
    }
    const { id } = getNextWorkflowTask(state)
    state = save(setWorkflowHandoffPhase(startWorkflowTask(state, id, now++), 'waiting-role', now++))
    state = save(setWorkflowHandoffPhase(state, 'dispatching', now++))
    state = save(setWorkflowHandoffPhase(state, 'queued', now++))
    state = save(markWorkflowTaskStarted(state, id, now++))
    state = save(completeWorkflowTask(state, {
      taskId: id,
      completionSummary: '已完成模块验证',
      implementationRationale: '复用共享状态迁移',
      verification: [{ check: `test ${id}`, status: 'passed', details: '合成结果：成功和失败路径均通过' }],
    }, now++))
    const task = state.tasks.find(item => item.id === id)
    const presentation = state.status === 'completed'
      ? { kind: 'workflow-completion', view: createWorkflowCompletionView(state, task) }
      : { kind: 'task-completion', view: createWorkflowTaskCompletionView(task), continuation: 'next-task' }
    const length = bytes(JSON.stringify(attachWorkflowPresentation(state, presentation)))
    details.push(length)
    views.push(length - bytes(snapshots.at(-1)))
  }
  assert.equal(state.status, 'completed')
  const restore = () => hydrateWorkflowState(JSON.parse(snapshots.at(-1)))
  const times = []
  for (let i = -20; i < 101; i++) {
    const start = performance.now()
    const result = restore()
    const elapsed = performance.now() - start
    assert.equal(result.ok, true, result.message)
    assert.equal(result.value.tasks.length, size)
    if (i >= 0)
      times.push(elapsed)
  }
  const stats = values => [values.reduce((a, b) => a + b), Math.max(...values)]
  return { size, writes: snapshots.length, snapshots: stats(snapshots.map(bytes)), details: stats(details), views: stats(views), medianMs: times.sort((a, b) => a - b)[50].toFixed(3) }
}

for (const size of [2, 12, 48])
  console.log(JSON.stringify(measure(size)))
