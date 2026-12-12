import '../scripts/test-bootstrap.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { completeWorkflowTask, createWorkflowState, hydrateWorkflowState, startWorkflowTask, requestWorkflowReplan, applyWorkflowReplan } from '../src/workflow.ts'
import { workflowGoalProgress } from '../src/workflow-goals.ts'
import { importedWorkflow } from '../src/session-handoff.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowMessages } from '../extensions/workflow/workflow-messages.ts'
import { createWorkflowCompletionView, createWorkflowTaskCompletionView } from '../extensions/workflow/workflow-completion-view.ts'
import { formatWorkflowCompletionSummaryText, formatWorkflowCompletionText } from '../extensions/workflow/workflow-completion-renderer.ts'
import { createCurrentWorkflowStatusView } from '../extensions/workflow/workflow-status-view.ts'
import { formatWorkflowStatusSummaryText, formatWorkflowStatusText } from '../extensions/workflow/workflow-status-renderer.ts'
import { workflowStatusToolSummary } from '../extensions/workflow/workflow-status-tool-text.ts'
import { formatWorkflowPauseSummary } from '../extensions/workflow/workflow-pause-renderer.ts'

function task(id, dependsOn = []) {
  return { id, dependsOn, task: id, files: ['src'], acceptanceCriteria: ['测试'] }
}
function plan(tasks) {
  return createWorkflowState({ summary: '导出', sessionId: 'first-session', tasks }, 1)
}
function check(status, name = 'Excel 导出') {
  return { check: name, status, details: status === 'passed' ? '已核对' : '需核对样本' }
}
function finish(state, taskId, verification, extra = {}) {
  const started = startWorkflowTask(state, taskId, state.updatedAt + 1)
  return completeWorkflowTask(started, { taskId, completionSummary: '交付 ' + taskId, implementationRationale: '按计划', verification, ...extra }, started.updatedAt + 1)
}
function reports(workflow) {
  const state = createExtensionRuntimeState()
  state.workflowState = workflow
  const view = createCurrentWorkflowStatusView(state)
  return [workflowStatusToolSummary(state), formatWorkflowStatusSummaryText(view), formatWorkflowStatusText(view), formatWorkflowPauseSummary(view.pause), formatWorkflowCompletionSummaryText(createWorkflowCompletionView(workflow))]
}
test('同一份 8/8 交付在模型状态、用户摘要、详情、暂停与最终报告逐项保留五个验证缺口', () => {
  let state = plan(Array.from({ length: 8 }, (_, index) => task('t' + index)))
  for (let index = 0; index < 8; index++)
    state = finish(state, 't' + index, [check(index === 0 ? 'failed' : index <= 4 ? 'not-run' : 'passed', '核验' + index)])
  for (const text of reports(state)) {
    assert.match(text, /8\/8/)
    assert.equal(text.match(/\[失败\]/gu)?.length, 1, text)
    assert.equal(text.match(/\[未执行\]/gu)?.length, 4, text)
    for (let i = 0; i < 5; i++)
      assert.ok(text.includes('核验' + i))
  }
})
function first(dependsOn = ['a']) {
  const state = plan([task('a'), task('b', dependsOn), task('c', ['a', 'b'])])
  state.goals = [{ id: 'export', parentId: state.workflowId, summary: '表格', constraints: [], createdAt: 1 }]
  state.tasks[0].goalId = 'export'
  return finish(state, 'a', [check('not-run'), check('failed', '格式')], { delivery: { followUps: ['核对交付窗口'] } })
}
const resolutions = ['a:check:1', 'a:check:2', 'a:follow-up:1'].map(issueId => ({ issueId, verificationIndex: 1, evidenceId: 'proof' }))
function resolve(state, items = resolutions, verification = [check('passed')]) {
  return finish(state, 'b', verification, { verificationEvidenceIds: ['proof'], delivery: { resolutions: items } })
}

test('同名通过不冲销，显式补验只关闭选中的直接依赖事项，历史可查，重规划和恢复仍一致', () => {
  const before = first()
  const unchanged = finish(before, 'b', [check('passed')])
  assert.equal(workflowGoalProgress(unchanged)[0].status, 'review-required')
  const partial = resolve(before, resolutions.slice(0, 1))
  const partialText = formatWorkflowCompletionSummaryText(createWorkflowCompletionView(partial))
  assert.doesNotMatch(partialText, /未执行/)
  assert.match(partialText, /失败.*格式/)
  assert.match(partialText, /核对交付窗口/)
  const after = resolve(before)
  assert.deepEqual(after.tasks[0], before.tasks[0])
  assert.equal(workflowGoalProgress(after)[0].status, 'completed')
  const requested = requestWorkflowReplan(after, { direction: '保留收尾' }, 20)
  const replanned = applyWorkflowReplan(requested, { revisionId: requested.pendingRevision.revisionId, summary: '交付', tasks: [], retainTaskIds: ['c'] }, 21)
  const completed = finish(replanned, 'c', [check('passed')])
  const restored = hydrateWorkflowState(JSON.parse(JSON.stringify(completed)))
  assert.equal(restored.ok, true)
  for (const text of reports(restored.value))
    assert.doesNotMatch(text, /\[未执行\]|\[失败\]|\[待处理\]|需注意|待核对|待处理：核对交付窗口/)
  const history = formatWorkflowCompletionText(createWorkflowCompletionView(restored.value))
  assert.match(history, /\[未执行\] Excel 导出/)
  assert.match(history, /核对交付窗口/)
  assert.match(history, /a:check:1.*proof/)
  assert.throws(() => finish(after, 'c', [check('passed')], { verificationEvidenceIds: ['proof'], delivery: { resolutions } }), { code: 'WORKFLOW_DELIVERY_INVALID' })
  const imported = importedWorkflow({ workflow: after }, 'next-session')
  assert.equal(workflowGoalProgress(imported)[0].status, 'review-required')
  assert.equal(imported.tasks[1].verificationEvidenceIds, undefined)
  assert.match(formatWorkflowCompletionSummaryText(createWorkflowCompletionView(imported)), /仅有历史验证/)
})

test('拒绝越权、重复、错指及缺失通过证据的解决记录，恢复不能绕过约束', () => {
  const source = first()
  const one = resolutions[0]
  const invalid = { code: 'WORKFLOW_DELIVERY_INVALID' }
  for (const change of [{ issueId: 'b:check:1' }, { issueId: 'a:check:3' }, { issueId: 'a:follow-up:2' }, { evidenceId: 'forged' }, { verificationIndex: 0 }, { verificationIndex: 2 }]) {
    assert.throws(() => resolve(source, [{ ...one, ...change }]), invalid)
    const stored = resolve(source)
    Object.assign(stored.tasks[1].delivery.resolutions[0], change)
    assert.equal(hydrateWorkflowState(stored).code, invalid.code)
  }
  assert.throws(() => resolve(first([])), invalid)
  assert.throws(() => resolve(source, [one, one]), invalid)
  for (const status of ['not-run', 'failed'])
    assert.throws(() => resolve(source, [one], [check(status)]), invalid)
  assert.equal(source.tasks[1].status, 'pending')
})

test('模型摘要保留总数和剩余提示，面向人的暂停与交付报告不限制黄色事项数量', () => {
  const state = finish(plan([task('a')]), 'a', Array.from({ length: 13 }, (_, i) => check('not-run', '系统核验' + i)))
  const [model, ...human] = reports(state)
  assert.match(model, /13项验证未执行/)
  assert.match(model, /另有 5 项.*detail=full/)
  for (const text of human)
    assert.equal(text.match(/\[未执行\]/gu).length, 13)
})

test('历史检查不能替代当前任务的补验证据，原有条目仍保留', () => {
  const state = resolve(first())
  state.tasks[1].verification[0].sourceSessionId = 'other'
  delete state.tasks[1].verificationEvidenceIds
  assert.equal(hydrateWorkflowState(state).code, 'WORKFLOW_DELIVERY_INVALID')
})

test('重规划保留原任务已解决标记，不向无关依赖派发补验正文', () => {
  const state = createExtensionRuntimeState()
  const workflow = resolve(first())
  workflow.tasks[2].dependsOn = ['a']
  workflow.tasks[1].completionSummary = '私有补验正文'
  state.workflowState = requestWorkflowReplan(workflow, { direction: '保留收尾' }, 20)
  const messages = createWorkflowMessages(state, { pi: { sendMessage() {} } })
  const prompt = messages.workflowReplanPrompt()
  assert.match(prompt, /resolvedIssueIds.*a:check:1.*a:check:2/)
  assert.doesNotMatch(prompt, /私有补验正文|proof|当前遗留事项/)
  state.workflowState = startWorkflowTask(workflow, 'c', 30)
  const dispatch = messages.workflowTaskPrompt('c')
  assert.doesNotMatch(dispatch, /缺少样本|需核对样本|待处理|私有补验正文|proof|issueId=/)
  const original = createWorkflowCompletionView(workflow).tasks[0]
  assert.deepEqual(original.verificationFailures, [])
  assert.deepEqual(original.verificationPending, [])
  assert.match(original.verification.join('\n'), /未执行.*Excel 导出/)
})

test('单任务与整队列对仅有历史通过项的判定一致', () => {
  const state = finish(plan([task('a')]), 'a', [check('passed')])
  state.tasks[0].verification[0].sourceSessionId = 'old'
  const single = createWorkflowTaskCompletionView(state.tasks[0])
  assert.deepEqual(single.task.attention, createWorkflowCompletionView(state).tasks[0].attention)
  assert.equal(single.task.attention[0].kind, 'imported')
})

test('执行中全量状态只向直接依赖展示已解决检查的完整原文', () => {
  const state = createExtensionRuntimeState()
  const workflow = resolve(first())
  workflow.tasks[0].verification[0].check = '仅允许直接依赖核对的原始命令'
  workflow.tasks[2].dependsOn = ['b']
  state.workflowState = startWorkflowTask(workflow, 'c', 30)
  const status = () => formatWorkflowStatusText(createCurrentWorkflowStatusView(state))
  assert.match(status(), /已解决.*a:check:1/)
  assert.doesNotMatch(status(), /仅允许直接依赖核对的原始命令/)
  state.workflowState.tasks[2].dependsOn.push('a')
  assert.match(status(), /仅允许直接依赖核对的原始命令/)
})
