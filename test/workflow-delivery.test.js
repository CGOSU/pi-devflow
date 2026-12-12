import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkflowDelivery } from '../extensions/workflow/workflow-delivery.ts'
import { renderWorkflowPresentation } from '../extensions/workflow/workflow-result-renderer.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowCompletionView } from '../extensions/workflow/workflow-completion-view.ts'
import { formatWorkflowCompletionSummaryText, formatWorkflowCompletionText, formatWorkflowCompletionTimingLines } from '../extensions/workflow/workflow-completion-renderer.ts'
import { hasCompleteToolPairs } from '../extensions/role/role-context-protocol.ts'

function fixture(overrides = {}) {
  const hooks = new Map()
  const sent = []
  const notifications = []
  let aborted = 0
  const ctx = { sessionManager: { getSessionId: () => 's' }, abort() {
    aborted++
  }, ui: { notify(message) {
    notifications.push(message)
  } } }
  const state = createExtensionRuntimeState()
  state.currentContext = ctx
  state.workflowState = {
    workflowId: 'w',
    sessionId: 's',
    planVersion: 1,
    recoveryGeneration: 0,
    status: 'completed',
    plan: { summary: 'Whole goal', constraints: ['No unrelated edits'] },
    tasks: [1, 2].map(id => ({ id: String(id), task: `Task ${id}`, status: 'completed', completionSummary: `Result ${id}`, implementationRationale: `Reason ${id}`, verification: [{ check: 'fixture check', status: 'passed', details: `pass ${id}` }, { check: 'fixture check', status: 'failed', details: `failure ${id}` }, { check: 'fixture check', status: 'not-run', details: `skipped ${id}` }] })),
  }
  const pi = { on(name, fn) {
    hooks.set(name, fn)
  }, sendMessage(...args) {
    sent.push(args)
  }, ...overrides }
  const controller = createWorkflowDelivery(pi, state)
  return { state, ctx, controller, sent, notifications, aborted: () => aborted, emit: (name, event = {}) => hooks.get(name)?.(event, ctx) }
}
const call = (...ids) => ({ role: 'assistant', content: ids.map(id => ({ type: 'toolCall', id, name: 'workflow', arguments: {} })) })
const result = id => ({ role: 'toolResult', toolCallId: id, content: [] })
const final = text => ({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } })

test('root-only prepare and immutable whole-workflow evidence', () => {
  for (const condition of ['root', 'running', 'paused', 'cancelled']) {
    const f = fixture()
    if (condition !== 'root')
      f.state.workflowState.status = condition
    const before = structuredClone(f.state.workflowState)
    const reportId = f.controller.prepare('complete')
    assert.equal(Boolean(reportId), condition === 'root')
    assert.equal(f.controller.prepare('complete'), undefined)
    f.emit('agent_settled')
    assert.equal(f.sent.length, condition === 'root' ? 1 : 0)
    if (condition === 'root') {
      const [message, options] = f.sent[0]
      assert.equal(message.display, true)
      assert.equal(message.details.reportId, reportId)
      assert.deepEqual(options, { triggerTurn: false })
      assert.equal(message.content, formatWorkflowCompletionSummaryText(createWorkflowCompletionView(f.state.workflowState)))
      assert.match(message.content, /2项验证失败/)
      assert.match(message.content, /2项验证未执行/)
    }
    assert.deepEqual(f.state.workflowState, before)
  }
})

test('默认工作流摘要有界，展开详情保留完整目标和逐项记录', () => {
  const f = fixture()
  const longGoal = '整体目标内容'.repeat(20)
  const longResult = '最终结果内容'.repeat(40)
  f.state.workflowState.plan.summary = longGoal
  f.state.workflowState.tasks[1].completionSummary = longResult
  const view = createWorkflowCompletionView(f.state.workflowState)
  const summary = formatWorkflowCompletionSummaryText(view)
  const lines = summary.split('\n')
  assert.ok(Array.from(lines[0]).length <= 80 + '工作流完成：'.length + 1)
  assert.ok(Array.from(lines[1]).length <= 160 + '结果： · 任务 2/2'.length + 1)
  assert.match(summary, /需注意：2项验证失败；2项验证未执行/)
  assert.match(summary, /失败.*fixture check.*failure 1/)
  assert.match(summary, /未执行.*fixture check.*skipped 2/)
  assert.doesNotMatch(summary, /详见展开详情|pass 1/)
  const details = formatWorkflowCompletionText(view)
  assert.ok(details.includes(longGoal))
  assert.ok(details.includes(longResult))
})

test('模型仅解释影响，引用任一提醒或计时都不改变程序交付的完整报告', async () => {
  const f = fixture()
  const events = []
  f.state.traceHandoff = (_ctx, event, data) => events.push({ event, data })
  f.controller.prepare('complete')
  const summary = formatWorkflowCompletionSummaryText(createWorkflowCompletionView(f.state.workflowState))
  const warning = summary.split('\n').find(line => line.includes('skipped 2'))
  assert.ok(warning)
  f.emit('message_end', final('部署还需要验证。\n' + warning + '\n' + summary.split('\n').at(-1)))
  assert.equal(f.sent.length, 0)
  await f.emit('agent_settled')
  await f.emit('agent_settled')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0][0].content, summary)
  assert.deepEqual(f.sent[0][1], { triggerTurn: false })
  assert.deepEqual(events, [{ event: 'workflow.delivery.prepared', data: {} }, { event: 'workflow.delivery.report_dispatched', data: {} }])
  assert.equal(f.emit('tool_call', { toolName: 'bash' }), undefined)
  assert.equal(f.emit('context_with_system', { messages: [] }), undefined)
})

test('报告逐行按结构化颜色显示并保留 Markdown 字面量，旧文本不推断语义', async () => {
  let renderer
  const f = fixture({ registerMessageRenderer(type, render) {
    assert.equal(type, 'pi-init-workflow-delivery-report')
    renderer = render
  } })
  f.state.workflowState.tasks[0].delivery = { followUps: ['**部署** <!--仅预览-->'] }
  f.controller.prepare('complete')
  await f.emit('agent_settled')
  const [message] = f.sent[0]
  const theme = { fg: (color, text) => '<' + color + '>' + text }
  const render = value => renderer(value, { outputPad: 0 }, theme).render(160).map(line => line.trimEnd())
  const lines = render(message)
  assert.equal(lines.length, message.content.split('\n').length)
  assert.ok(lines.some(line => line.startsWith('<accent>工作流完成')))
  assert.ok(lines.some(line => line.startsWith('<warning>') && line.includes('**部署** <!--仅预览-->')))
  assert.ok(lines.some(line => line.startsWith('<warning>') && line.includes('[未执行]')))
  assert.ok(lines.some(line => line.startsWith('<error>') && line.includes('[失败]')))
  assert.doesNotMatch(JSON.stringify(message.details), /部署|fixture check/)
  assert.deepEqual(render({ content: '[失败] 原样保留\n<!--备注-->' }), ['[失败] 原样保留', '<!--备注-->'])
})

test('只有同一报告在当前分支的 TUI 出现后，已创建的工具组件才折叠摘要', async () => {
  let renderer
  const f = fixture({ registerMessageRenderer(_type, render) {
    renderer = render
  } })
  const reportId = f.controller.prepare('complete')
  const view = { ...createWorkflowCompletionView(f.state.workflowState), reportId }
  const theme = { fg: (_color, text) => text, bold: text => text }
  const component = expanded => renderWorkflowPresentation({ kind: 'workflow-completion', view }, expanded, theme, f.controller.isReportDisplayed)
  const tool = component(false)
  const summary = () => tool.render(160).join('\n')
  assert.match(summary(), /skipped 2/)
  await f.emit('agent_settled')
  const [message] = f.sent[0]
  const render = value => renderer(value, { outputPad: 0 }, theme).render(160).join('\n')
  assert.match(summary(), /skipped 2/)
  render({ ...message, details: { reportId: 'x'.repeat(36) } })
  render({ ...message, display: false })
  render({ ...message, content: '' })
  assert.match(summary(), /skipped 2/)
  assert.match(render(message), /skipped 2/)
  assert.match(summary(), /需注意.*展开查看详情/)
  assert.doesNotMatch(summary(), /skipped 2/)
  assert.match(component(true).render(160).join('\n'), /skipped 2/)
  f.emit('input', { source: 'interactive' })
  f.emit('agent_start')
  f.emit('session_tree', { oldLeafId: 'same', newLeafId: 'same' })
  assert.doesNotMatch(summary(), /skipped 2/)
  for (const reset of ['session_tree', 'session_start', 'session_compact', 'session_shutdown']) {
    f.emit(reset, { oldLeafId: 'old', newLeafId: 'new' })
    assert.match(summary(), /skipped 2/, reset)
    render(structuredClone(message))
    assert.doesNotMatch(summary(), /skipped 2/)
  }
})

test('context preserves all users/system and whole completing call group plus suffix', () => {
  const f = fixture()
  f.controller.prepare('complete')
  const summary = { role: 'compactionSummary', summary: 'Prior constraints', tokensBefore: 10000, timestamp: 0 }
  const messages = [{ role: 'system', content: 'host' }, summary, { role: 'user', content: 'goal' }, call('old'), result('old'), call('sibling', 'complete'), result('sibling'), result('complete'), { role: 'custom', content: 'suffix' }]
  const before = structuredClone(messages)
  const out = f.emit('context_with_system', { messages }).messages
  assert.deepEqual(out.slice(0, -1), [...messages.slice(0, 3), ...messages.slice(5)])
  assert.ok(hasCompleteToolPairs(out.filter(m => m.role !== 'system')))
  assert.match(out.at(-1).content, /Do not re-investigate/)
  assert.match(out.at(-1).content, /one or two sentences/)
  assert.doesNotMatch(out.at(-1).content, /verbatim|Copy the following/)
  assert.equal(out.at(-1).content.match(/skipped 2/g)?.length, 1)
  assert.deepEqual(messages, before)
})

function runningReport(unreadableLeaf = false, observation = 'Retained observation') {
  const f = fixture()
  f.ctx.model = { contextWindow: 128000 }
  const goal = { role: 'user', content: 'Goal' }
  const host = { role: 'system', content: 'Host with tools' }
  const callGroup = call('sibling', 'complete')
  Object.assign(callGroup.content[1], { name: 'task_workflow', arguments: { action: 'complete' } })
  callGroup.stopReason = 'toolUse'
  const branch = [{ id: 'source', type: 'message', message: goal }]
  f.ctx.sessionManager.getLeafId = () => {
    if (unreadableLeaf)
      throw new Error('Session leaf unavailable')
    return branch.at(-1).id
  }
  f.ctx.sessionManager.getBranch = () => branch
  f.state.activeRole = { role: 'developer-test' }
  const workflow = f.state.workflowState
  const task = workflow.tasks[1]
  const handoff = { workflowId: 'w', planVersion: 1, sessionId: 's', recoveryGeneration: 0, taskId: task.id, attemptId: 'attempt', handoffId: 'handoff', phase: 'executing' }
  Object.assign(task, { role: 'developer-test', status: 'in_progress' })
  Object.assign(workflow, { status: 'running', currentTaskId: task.id, handoff })
  const prefix = [host, goal, { role: 'custom', content: observation }, call('recent'), result('recent'), { role: 'system', content: 'Running task' }]
  f.emit('context_with_system', { messages: structuredClone(prefix) })
  f.emit('before_provider_request')
  const end = () => {
    f.emit('message_end', { message: callGroup })
    branch.push({ id: 'complete-entry', type: 'message', message: callGroup })
    f.emit('tool_call', { toolName: 'task_workflow', toolCallId: 'complete', input: { action: 'complete' } })
    Object.assign(workflow, { status: 'completed', recoveryGeneration: 1 })
    delete workflow.currentTaskId
    delete workflow.handoff
    task.status = 'completed'
    f.controller.prepare('complete')
  }
  const suffix = [callGroup, result('sibling'), result('complete'), { role: 'system', content: 'Completed' }, { role: 'user', content: 'New constraint' }]
  const messages = [host, goal, call('archived'), result('archived'), call('recent'), result('recent'), ...suffix]
  return { ...f, branch, handoff, end, prefix, suffix, messages }
}

test('the final task prefix also needs room for the report and its answer', () => {
  for (const model of [{ contextWindow: 32000, maxTokens: 30000 }, { api: 'pi-virtual', contextWindow: 128000 }]) {
    const f = runningReport(false, 'retained '.repeat(4000))
    f.ctx.model = model
    f.end()
    const { messages } = f.emit('context_with_system', { messages: f.messages })
    assert.equal(messages.some(message => message.role === 'custom' && message.content.startsWith('retained ')), false)
    assert.deepEqual(messages.slice(0, -1), [...f.messages.slice(0, 2), ...f.suffix])
    assert.equal(f.aborted(), 0)
  }
})

test('a fallback report preserves earlier failures as complete groups even if the sampled prefix lacks them', () => {
  const f = runningReport()
  const failed = [call('succeeded', 'failed'), result('succeeded'), { ...result('failed'), isError: false, details: { exit_code: 7 } }]
  f.messages.splice(2, 0, ...failed)
  f.end()
  const { messages } = f.emit('context_with_system', { messages: f.messages })
  assert.deepEqual(messages.slice(0, -1), [...f.messages.slice(0, 2), ...failed, ...f.suffix])
  assert.ok(hasCompleteToolPairs(messages.filter(message => message.role !== 'system')))
})

test('a report too large even with only protected history settles once without dropping a constraint', async () => {
  const f = fixture()
  f.ctx.model = { contextWindow: 32000, maxTokens: 30000 }
  f.controller.prepare('complete')
  const constraint = { role: 'user', content: 'Do not edit '.repeat(2000) }
  const input = [constraint, call('complete'), result('complete')]
  const { messages } = f.emit('context_with_system', { messages: input })
  assert.deepEqual(messages.slice(0, -1), input)
  assert.equal(f.aborted(), 1)
  await f.emit('agent_settled', { aborted: true })
  await f.emit('agent_settled', { aborted: true })
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0][0].content, formatWorkflowCompletionSummaryText(createWorkflowCompletionView(f.state.workflowState)))
  assert.equal(f.state.workflowState.status, 'completed')
  assert.equal(f.state.userStopRequested, false)
})

test('an unavailable abort or queued input preserves the minimal report request and leaves the queue alone', () => {
  for (const reason of ['pending', 'abort-unavailable', 'unknown-route']) {
    const f = fixture()
    f.ctx.model = { contextWindow: 32000, maxTokens: 30000, api: reason === 'unknown-route' ? 'pi-virtual' : 'faux' }
    f.ctx.hasPendingMessages = () => reason === 'pending'
    if (reason === 'abort-unavailable')
      f.ctx.abort = () => {
        throw new Error('Host unavailable')
      }
    f.controller.prepare('complete')
    const input = [{ role: 'user', content: 'Keep '.repeat(4000) }, call('complete'), result('complete')]
    const { messages } = f.emit('context_with_system', { messages: input })
    assert.deepEqual(messages.slice(0, -1), input)
    assert.equal(f.aborted(), 0)
  }
})

test('report keeps the completing request projection in order and appends the whole completion group with new directives', () => {
  const f = runningReport()
  f.end()
  for (let attempt = 0; attempt < 2; attempt++) {
    const { messages } = f.emit('context_with_system', { messages: structuredClone(f.messages) })
    assert.deepEqual(messages.slice(0, -1), [...f.prefix, ...f.suffix])
    assert.match(messages.at(-1).content, /Result 2/)
  }
})

test('report falls back to its bounded evidence when source branch, attempt or completion ID differ', () => {
  for (const change of ['branch', 'attempt', 'call', 'constraint', 'leaf-read', 'branch-read']) {
    const f = runningReport(change === 'leaf-read')
    if (change === 'attempt')
      f.handoff.attemptId = 'another-attempt'
    if (change === 'call')
      f.suffix[0].content[1].arguments.action = 'status'
    f.end()
    if (change === 'branch')
      f.branch.shift()
    if (change === 'constraint')
      f.messages.splice(1, 0, { role: 'user', content: 'Changed before completing' })
    if (change === 'branch-read') {
      f.ctx.sessionManager.getBranch = () => {
        throw new Error('Session branch unavailable')
      }
    }
    const { messages } = f.emit('context_with_system', { messages: f.messages })
    assert.ok(!messages.some(message => message.content === 'Retained observation'), change)
    assert.ok(!messages.some(message => message.toolCallId === 'archived'), change)
    if (change === 'constraint')
      assert.ok(messages.some(message => message.content === 'Changed before completing'))
    assert.deepEqual(messages.slice(-2)[0], f.suffix.at(-1))
  }
})

test('unsafe or missing call boundary keeps original context intact', () => {
  for (const messages of [[call('other'), result('other')], [call('complete', 'missing'), result('complete')], [result('orphan'), call('complete'), result('complete')]]) {
    const f = fixture()
    f.controller.prepare('complete')
    const out = f.emit('context_with_system', { messages }).messages
    // An orphan before a safe completing group may be removed, never introduced.
    if (messages[0].role !== 'toolResult')
      assert.deepEqual(out.slice(0, -1), messages)
    else assert.ok(hasCompleteToolPairs(out))
  }
})

test('程序交付不依赖模型文本、空回复、错误或额外工具提案', async () => {
  for (const kind of ['normal', 'empty', 'error', 'tool']) {
    const f = fixture()
    f.controller.prepare('complete')
    const event = final(kind === 'empty' ? '  ' : 'The result needs review.')
    if (kind === 'error')
      event.message.stopReason = 'error'
    if (kind === 'tool')
      event.message.content.push({ type: 'toolCall', id: 'x' })
    f.emit('message_end', event)
    await Promise.all([f.emit('agent_settled'), f.emit('agent_settled')])
    assert.equal(f.controller.prepare('complete'), undefined)
    await f.emit('agent_settled')
    assert.equal(f.sent.length, 1, kind)
    assert.equal(f.sent[0][0].content, formatWorkflowCompletionSummaryText(createWorkflowCompletionView(f.state.workflowState)), kind)
    assert.deepEqual(f.sent[0][1], { triggerTurn: false })
  }
})

test('completion report uses recorded timestamps and active duration regardless of model claims', async () => {
  const f = fixture()
  Object.assign(f.state.workflowState, { startedAt: 1000, completedAt: 31000, pausedMilliseconds: 10000 })
  const timing = formatWorkflowCompletionTimingLines(createWorkflowCompletionView(f.state.workflowState))
  f.controller.prepare('complete')
  f.emit('message_end', final('All done. Total time: 30 seconds.'))
  await f.emit('agent_settled')
  for (const line of timing) assert.ok(f.sent[0][0].content.includes(line))
  assert.match(f.sent[0][0].content, /总耗时：20 秒（不含暂停）/)
  assert.doesNotMatch(f.sent[0][0].content, /Result 1/)
})

test('real inputs and lifecycle clear but extension reminders/provider requests do not', () => {
  for (const event of ['input-user', 'input-rpc', 'input-extension', 'agent_start', 'session_start', 'session_tree', 'session_shutdown', 'before_provider_request']) {
    const f = fixture()
    f.controller.prepare('complete')
    if (event.startsWith('input-'))
      f.emit('input', { source: event === 'input-user' ? 'interactive' : event.slice(6) })
    else f.emit(event)
    f.emit('agent_settled')
    assert.equal(f.sent.length, ['input-extension', 'before_provider_request'].includes(event) ? 1 : 0, event)
  }
})

test('receipt invalidates across identity and role/recovery generations', () => {
  for (const mutate of [f => f.state.workflowState.sessionId = 'other', f => f.state.workflowState.workflowId = 'other', f => f.state.workflowState.planVersion++, f => f.state.workflowState.recoveryGeneration++, f => f.state.roleContextGeneration++, f => f.state.roleTransitionGeneration++, f => f.state.roleRecoveryPending = true, f => f.state.activeRole = { role: 'other' }]) {
    const f = fixture()
    f.controller.prepare('complete')
    mutate(f)
    f.emit('agent_settled')
    assert.equal(f.sent.length, 0)
  }
})

test('extra report-phase tools are blocked and aborted then the one report needs no new turn', async () => {
  const f = fixture()
  f.controller.prepare('complete')
  f.emit('message_end', final('An explanation does not close the report phase.'))
  assert.equal(f.emit('tool_call', { toolName: 'bash' }).block, true)
  assert.equal(f.aborted(), 1)
  f.emit('message_end', final('not accepted after abort'))
  await f.emit('agent_settled')
  await f.emit('agent_settled')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0][0].content, formatWorkflowCompletionSummaryText(createWorkflowCompletionView(f.state.workflowState)))
  assert.deepEqual(f.sent[0][1], { triggerTurn: false })
})

test('report dispatch rejection is observed once without false success or automatic retries', async () => {
  let attempts = 0
  const f = fixture({ async sendMessage() {
    attempts++
    throw new Error('private transport failure')
  } })
  const events = []
  f.state.traceHandoff = (_ctx, event) => events.push(event)
  f.controller.prepare('complete')
  await f.emit('agent_settled')
  await f.emit('agent_settled')
  assert.equal(attempts, 1)
  assert.ok(events.includes('workflow.delivery.report_failed'))
  assert.equal(events.includes('workflow.delivery.report_dispatched'), false)
  assert.match(f.notifications[0], /Result 2/)
  assert.equal(f.emit('tool_call', { toolName: 'bash' }), undefined)
})

test('跨回合后收到旧派发失败，不向新回合显示旧工作流正文', async () => {
  const { promise, reject } = Promise.withResolvers()
  const f = fixture({ sendMessage: () => promise })
  f.controller.prepare('complete')
  const sent = f.emit('agent_settled')
  f.emit('input', { source: 'interactive' })
  reject(new Error('Transport failed'))
  await sent
  assert.deepEqual(f.notifications, [])
})

test('flat cancelled work and unknown effects remain visible without replay', async () => {
  const f = fixture()
  f.state.workflowState.tasks.push({ id: 'retired', task: 'Cancelled work', status: 'superseded', blockReason: 'Cancelled: Needs review', outcomeUnknown: true })
  f.controller.prepare('complete')
  await f.emit('agent_settled')
  assert.match(f.sent[0][0].content, /1项阻塞记录待核对/)
  assert.match(f.sent[0][0].content, /1项任务结果未知，禁止重放/)
  const details = formatWorkflowCompletionText(createWorkflowCompletionView(f.state.workflowState))
  assert.match(details, /Cancelled/)
  assert.match(details, /Needs review/)
  assert.match(details, /副作用结果未知/)
})

test('只复用本次完整交付回执，末任务按实际调度顺序取，程序直接交付待办', async () => {
  const f = fixture()
  const task = f.state.workflowState.tasks[0]
  task.delivery = { followUps: ['核对迁移窗口'], receipts: [{ summary: 'build 782', evidenceId: 'source' }] }
  const report = formatWorkflowCompletionText(createWorkflowCompletionView(f.state.workflowState, task))
  f.controller.prepare('complete', task.id)
  for (const [id, text] of [['complete', report], ['complete', 'truncated'], ['other', report]]) {
    const receipt = { ...result(id), toolName: 'task_workflow', content: [{ type: 'text', text }] }
    const out = f.emit('context_with_system', { messages: [call(id), receipt] }).messages
    const prompt = out.at(-1).content
    if (id === 'complete' && text === report) {
      assert.doesNotMatch(prompt, /build 782|核对迁移窗口|skipped 1|总耗时/)
      assert.ok(out.includes(receipt))
    }
    else {
      assert.ok(prompt.endsWith(report))
      assert.match(prompt, /最终结果：Result 1/)
    }
  }
  f.emit('message_end', final('任务已完成'))
  await f.emit('agent_settled')
  assert.match(f.sent[0][0].content, /待处理.*核对迁移窗口/)
  assert.doesNotMatch(f.sent[0][0].content, /build 782/)
})

test('model basis preserves full immutable evidence while the program delivers its concise projection', async () => {
  const f = fixture()
  const view = createWorkflowCompletionView(f.state.workflowState)
  const report = formatWorkflowCompletionText(view)
  const summary = formatWorkflowCompletionSummaryText(view)
  f.controller.prepare('complete')
  f.state.workflowState.tasks[0].completionSummary = 'Later mutation'
  const basis = f.emit('context_with_system', { messages: [] }).messages.at(-1).content
  assert.ok(basis.endsWith(report))
  await f.emit('agent_settled')
  assert.equal(f.sent[0][0].content, summary)
  assert.doesNotMatch(report, /Later mutation/)
  assert.match(report, /未记录的验证、提交及推送状态均未知/)
  assert.match(report, /不会自动续跑或重放/)
})
