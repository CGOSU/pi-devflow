import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkflowActions } from '../extensions/workflow/workflow-actions.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowState, startWorkflowTask } from '../src/workflow.ts'
import { markWorkflowTaskStarted } from './support/workflow-fixtures.js'
import { ARCHIVE_LIMIT, PREVIEW_THRESHOLD, previewText } from '../src/observation-text.ts'
import { TASK_MEMORY_LIMITS } from '../src/task-memory-protocol.ts'
import { formatWorkflowStatusText } from '../extensions/workflow/workflow-status-renderer.ts'
import { createCurrentWorkflowStatusView } from '../extensions/workflow/workflow-status-view.ts'

test('执行中的大状态预览同轮提供当前身份和最近来源，保留原文并避开定向回查', async () => {
  const state = createExtensionRuntimeState()
  const planned = createWorkflowState({ sessionId: 'session', summary: '长计划'.repeat(180), tasks: [{ id: 'task', task: 'Task', files: ['src'], acceptanceCriteria: ['done'] }] }, 1)
  state.workflowState = markWorkflowTaskStarted(startWorkflowTask(planned, 'task', 2), 'task', 3)
  const observations = Array.from({ length: 16 }, (_, i) => ({
    id: 'source-' + String(i).padStart(2, '0'),
    toolName: 'bash',
    outcome: i === 14 ? 'tool-error' : 'tool-ok',
    summary: '观察'.repeat(110),
  }))
  const memory = { revision: 17, identity: { ...state.workflowState.handoff }, observations, omittedObservations: 3 }
  const actions = createWorkflowActions(state, { roleRuntime: {}, taskMemory: { read: () => ({ status: 'available', memory }) } })
  const query = async evidenceIds => (await actions.runTaskWorkflowAction({ action: 'status', detail: 'full', evidenceIds }, undefined, {})).content[0].text
  const full = await query()
  assert.ok(full.includes(JSON.stringify(observations)))
  for (const direct of [true, false]) {
    const preview = previewText(full, 'df_test', 'task_workflow', direct)
    assert.ok(preview.includes(JSON.stringify(createCurrentWorkflowStatusView(state).identity.handoff)))
    const index = JSON.parse(preview.split('\n').at(-1))
    assert.equal(index.revision, 17)
    assert.equal(index.omittedObservations, 11)
    assert.deepEqual(index.observations.map(({ id, outcome }) => [id, outcome]), observations.slice(-8).map(o => [o.id, o.outcome]))
    assert.ok(index.observations.at(-1).summary)
    assert.match(preview, /不代表验收或授权/)
  }
  assert.doesNotMatch(await query(['source-10']), /不代表验收或授权/)
  memory.identity.taskId = 'other'
  assert.doesNotMatch(await query(), /不代表验收或授权/)
  memory.identity.taskId = 'task'
  memory.observations = observations.slice(-1)
  assert.doesNotMatch(await query(), /不代表验收或授权/)
  memory.observations[0].summary = 'x'.repeat(ARCHIVE_LIMIT)
  assert.doesNotMatch(await query(), /不代表验收或授权/)
})

test('长来源编号保持完整，来源索引优先保留最新结果并报告省略数，跨任务不列出', async () => {
  const state = createExtensionRuntimeState()
  const planned = createWorkflowState({ sessionId: 'session', summary: 'Goal', tasks: [{ id: 'task', task: 'Task', files: ['src'], acceptanceCriteria: ['done'] }] }, 1)
  state.workflowState = markWorkflowTaskStarted(startWorkflowTask(planned, 'task', 2), 'task', 3)
  const observations = Array.from({ length: TASK_MEMORY_LIMITS.observations }, (_, i) => ({
    id: '长'.repeat(210) + i,
    toolName: 'bash',
    outcome: 'tool-ok',
    summary: '📌'.repeat(200),
  }))
  const memory = { revision: 7, identity: { ...state.workflowState.handoff }, observations, omittedObservations: 2 }
  const actions = createWorkflowActions(state, { roleRuntime: {}, taskMemory: { read: () => ({ status: 'available', memory }) } })
  const query = async () => (await actions.runTaskWorkflowAction({ action: 'status', detail: 'sources' }, undefined, {})).content[0].text
  const text = await query()
  assert.ok(Buffer.byteLength(text) <= PREVIEW_THRESHOLD)
  const result = JSON.parse(text.split('\n').at(-1))
  assert.equal(result.observations.at(-1).id, observations.at(-1).id)
  assert.equal(result.omittedObservations, observations.length + 2 - result.observations.length)
  assert.equal(memory.observations.length, TASK_MEMORY_LIMITS.observations)
  memory.identity.taskId = 'other'
  assert.doesNotMatch(await query(), /长长/)
})

test('status defaults to actionable summary while full history remains explicit and UI details survive', async () => {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ sessionId: 'status-session', summary: 'Keep current goal', tasks: Array.from({ length: 40 }, (_, i) => ({ id: `task-${i}`, task: `Task ${i}`, files: ['src'], acceptanceCriteria: ['done'] })) }, 1)
  for (const task of state.workflowState.tasks.slice(0, 39)) {
    task.status = 'completed'
    task.completionSummary = 'HISTORICAL_RESULT_'.repeat(500)
  }
  const actions = createWorkflowActions(state, { report: { formatWorkflowState: () => formatWorkflowStatusText(createCurrentWorkflowStatusView(state)) }, roleRuntime: {} })
  const compact = await actions.runTaskWorkflowAction({ action: 'status' }, undefined, {})
  assert.ok(compact.content[0].text.length < 2500)
  assert.doesNotMatch(compact.content[0].text, /HISTORICAL_RESULT/)
  assert.match(compact.content[0].text, /39\/40/)
  assert.match(compact.content[0].text, /detail="full"/)
  assert.match(compact.content[0].text, /等待调度/)
  assert.equal(compact.details.workflowPresentation.view.tasks.length, 40)
  const full = await actions.runTaskWorkflowAction({ action: 'status', detail: 'full' }, undefined, {})
  assert.match(full.content[0].text, /HISTORICAL_RESULT/)
  assert.deepEqual(full.details.tasks, compact.details.tasks)
})

test('summary keeps recovery and unknown-outcome warnings and checkpoint revision without expanding observations', async () => {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ sessionId: 'status-session', summary: 'Goal', reviewRequired: true, tasks: [{ id: 'task', task: 'Task', files: ['src'], acceptanceCriteria: ['done'] }] }, 1)
  state.workflowState.tasks[0].outcomeUnknown = true
  state.roleRecoveryPending = true
  const memory = { status: 'available', memory: { revision: 7, identity: { taskId: 'task' }, checkpoint: { step: 'Saved progress', nextStep: 'Check contract' }, observations: [{ summary: 'PRIVATE_OBSERVATION'.repeat(1000) }] } }
  const actions = createWorkflowActions(state, { report: { formatWorkflowState: () => formatWorkflowStatusText(createCurrentWorkflowStatusView(state)) }, roleRuntime: {}, taskMemory: { read: () => memory } })
  const result = await actions.runTaskWorkflowAction({ action: 'status' }, undefined, {})
  assert.match(result.content[0].text, /结果未知/)
  assert.match(result.content[0].text, /ROLE_RECOVERY_PENDING|恢复/)
  assert.match(result.content[0].text, /expectedMemoryRevision=7/)
  assert.doesNotMatch(result.content[0].text, /PRIVATE_OBSERVATION/)
  const full = await actions.runTaskWorkflowAction({ action: 'status', detail: 'full' }, undefined, {})
  assert.match(full.content[0].text, /PRIVATE_OBSERVATION/)
})
