import assert from 'node:assert/strict'
import test from 'node:test'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, ExtensionRunner, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { completeWorkflowTask, createWorkflowState, startWorkflowTask, workflowHandoffIdentity } from '../src/workflow.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createRoleContextView } from '../extensions/role/role-context-view.ts'
import { createRoleContextPipeline } from '../extensions/role/role-context-pipeline.ts'
import { ROLE_RECOVERY_MESSAGE_TYPE } from '../extensions/role/role-recovery.ts'
import { hasCompleteToolPairs } from '../extensions/role/role-context-protocol.ts'
import { createWorkflowDelivery } from '../extensions/workflow/workflow-delivery.ts'
import { registerSourceCompaction } from '../extensions/session/source-compaction.ts'
import { withTempDirectory } from './support/temp-directory.js'
import { markWorkflowTaskStarted } from './support/workflow-fixtures.js'

const text = value => [{ type: 'text', text: value }]
const call = (id, name = 'read', args = {}) => ({ type: 'toolCall', id, name, arguments: args })
const assistant = (...content) => fauxAssistantMessage(content, { stopReason: 'toolUse', timestamp: 1 })
const result = (id, content, options) => ({ role: 'toolResult', toolName: 'read', toolCallId: id, content: text(content), isError: false, timestamp: 2, ...options })
const user = content => ({ role: 'user', content, timestamp: 3 })

function fixture(session = SessionManager.inMemory()) {
  const sent = []
  let aborted = false
  const ctx = { sessionManager: session, model: { contextWindow: 272000 }, abort() {
    aborted = true
  } }
  const state = createExtensionRuntimeState()
  state.currentContext = ctx
  const handlers = new Map()
  const pi = { on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler])
  }, sendMessage(message) {
    sent.push(message)
  } }
  const errors = []
  const runner = new ExtensionRunner([{ path: 'completed', handlers }], {}, process.cwd(), session, {})
  runner.createContext = () => ctx
  runner.onError(error => errors.push(error))
  const view = createRoleContextView(state)
  createRoleContextPipeline(pi, state, { contextView: view.context })
  const delivery = createWorkflowDelivery(pi, state)
  const append = (...messages) => messages.forEach(message => session.appendMessage(message))
  const messages = () => session.buildSessionContext().messages
  function finish(last, observations = [], earlier = [], planning = []) {
    const tasks = [...earlier, last].map(id => ({ id, task: id, files: ['src'], acceptanceCriteria: ['checked'] }))
    let plan = createWorkflowState({ summary: last, sessionId: session.getSessionId(), tasks }, 1)
    if (planning.length) {
      append(...planning, assistant(call('plan', 'task_workflow', { action: 'plan' })))
      session.appendCustomEntry('pi-init-workflow', plan)
      append(result('plan', 'Plan accepted', { toolName: 'task_workflow', details: structuredClone(plan) }))
    }
    let now = 1
    for (const { id } of tasks) {
      const running = startWorkflowTask(plan, id, ++now)
      session.appendCustomMessageEntry('pi-init-workflow-task', 'Run task', false, workflowHandoffIdentity(running))
      append(assistant(call(id)), result(id, 'large source '.repeat(24000)))
      if (id === last)
        append(...observations)
      append(assistant(call(id + '-failed')), result(id + '-failed', 'Check failed', { isError: true }))
      session.appendCustomMessageEntry('unknown-outcome', 'Do not retry', false)
      const complete = id + '-complete'
      append(assistant(call(id + '-sibling'), call(complete, 'task_workflow', { action: 'complete' })))
      plan = completeWorkflowTask(running, {
        taskId: id,
        completionSummary: 'Finished',
        implementationRationale: 'As requested',
        verification: [{ check: 'lint', status: 'failed', details: 'Known errors' }],
      }, ++now)
      session.appendCustomEntry('pi-init-workflow', plan)
      append(result(id + '-sibling', 'Sibling'), result(complete, 'Verification details', { toolName: 'task_workflow', details: structuredClone(plan) }))
    }
    state.workflowState = plan
    return last + '-complete'
  }
  return { session, state, runner, errors, append, messages, finish, delivery, sent, aborted: () => aborted }
}

// Only Pi's automatic, oversized summary can omit verified tool groups.
// Supply the same projected messages that Pi passes to the summary hook.
function oversizedSummary(f, messages = f.messages()) {
  let beforeCompact
  registerSourceCompaction({ on: (_, handler) => {
    beforeCompact = handler
  } }, f.state)
  const sessionManager = {
    getSessionId: () => f.session.getSessionId(),
    getBranch: () => f.session.getBranch(),
    getLeafId: () => f.session.getLeafId(),
    buildSessionProjection: () => ({ messages }),
  }
  const preparation = { messagesToSummarize: messages, turnPrefixMessages: [], tokensBefore: 300000 }
  beforeCompact({ reason: 'threshold', preparation, branchEntries: f.session.getBranch() }, { ...f.state.currentContext, sessionManager })
  return preparation.messagesToSummarize
}

test('SDK follow-ups append to both finished workflows without retiring tools or triggering compaction', async () => {
  const f = fixture()
  f.append(user('Original constraint'))
  f.finish('first')
  f.append({ ...assistant(...text('First answer')), stopReason: 'stop' }, user('Ordinary question'), assistant(call('ordinary')), result('ordinary', 'Unrelated answer'))
  f.delivery.prepare(f.finish('second'))
  await f.runner.emit({ type: 'agent_settled' })
  assert.equal(f.sent.length, 1)
  const [report] = f.sent
  f.session.appendCustomMessageEntry(report.customType, report.content, report.display, report.details)
  const history = structuredClone(f.messages())
  await f.runner.emit({ type: 'input', source: 'interactive', text: 'What failed?' })
  await f.runner.emit({ type: 'agent_start' })
  f.append(user('What failed?'))
  const source = f.messages()
  const before = structuredClone(source)
  const followup = await f.runner.emitContext(source)
  assert.deepEqual(f.errors, [])
  assert.deepEqual(followup, [...history, user('What failed?')])
  assert.ok(hasCompleteToolPairs(followup))
  assert.deepEqual(source, before)
  f.state.currentContext.model = { contextWindow: 32000, maxTokens: 30000 }
  let compactions = 0
  f.state.currentContext.compact = () => compactions++
  const suffix = [assistant(call('new')), result('new', 'new source '.repeat(20000)), user('Fix that')]
  f.append(...suffix)
  assert.deepEqual(await f.runner.emitContext(f.messages()), [...followup, ...suffix])
  assert.equal(compactions, 0)
  assert.deepEqual(f.messages(), [...before, ...suffix])
  assert.deepEqual(f.errors, [])
})

test('follow-ups extend the final role’s view and respect later redactions of visible reads', async () => {
  const f = fixture()
  const { session, state } = f
  f.append(user('Keep the public API'))
  const tasks = ['developer-test', 'docs-commit'].map(role => ({ id: role, role, task: role, files: ['src'], acceptanceCriteria: ['Checked'] }))
  let now = 1
  state.workflowState = createWorkflowState({ sessionId: session.getSessionId(), summary: 'Deliver', tasks }, now)
  let lastRequest
  let suffixStart
  for (const { id, role } of tasks) {
    state.activeRole = { role }
    const running = startWorkflowTask(state.workflowState, id, ++now)
    state.workflowState = markWorkflowTaskStarted(running, id, ++now)
    session.appendCustomEntry('pi-init-workflow', state.workflowState)
    session.appendCustomMessageEntry('pi-init-workflow-task', 'Run task', false, workflowHandoffIdentity(state.workflowState))
    f.append(assistant(call(id)), result(id, role + ' source'))
    if (role === 'developer-test')
      f.append(assistant(call('failed')), result('failed', 'Keep failure', { isError: true }))
    const messages = f.messages()
    lastRequest = await f.runner.emitContext(messages)
    suffixStart = messages.length
    const complete = id + '-complete'
    f.append(assistant(call(complete, 'task_workflow', { action: 'complete' })))
    state.workflowState = completeWorkflowTask(state.workflowState, {
      taskId: id,
      completionSummary: 'Done',
      implementationRationale: 'As requested',
      verification: [{ check: 'unit', status: 'passed', details: 'Passed' }],
    }, ++now)
    session.appendCustomEntry('pi-init-workflow', state.workflowState)
    f.append(result(complete, 'Done', { toolName: 'task_workflow', details: structuredClone(state.workflowState) }))
  }
  assert.deepEqual(lastRequest.filter(message => message.role === 'toolResult').map(message => message.toolCallId), ['failed', 'docs-commit'])
  f.append(user('What changed?'))
  const followup = [...lastRequest, ...f.messages().slice(suffixStart)]
  assert.deepEqual(await f.runner.emitContext(f.messages()), followup)
  const redact = messages => messages.map(message => message.toolCallId === 'docs-commit' ? { ...message, content: text('[redacted]') } : message)
  assert.deepEqual(await f.runner.emitContext(redact(f.messages())), redact(followup))
  // A native summary can shift the old indices even when later turns restore the same message count.
  const summary = { role: 'compactionSummary', summary: 'Keep the public API', tokensBefore: 300000, timestamp: 4 }
  const remaining = redact(f.messages())
  remaining.splice(0, remaining.findIndex(message => message.toolCallId === 'failed') - 1, summary)
  remaining.push(assistant(call('later')), result('later', 'Current source'), user('Continue'))
  assert.deepEqual(await f.runner.emitContext(remaining), remaining)
  assert.deepEqual(f.errors, [])
})

test('a reopened workflow keeps earlier planning reads and completion receipts before the recovery notice', () => withTempDirectory(async (cwd) => {
  const f = fixture(SessionManager.create(cwd, cwd))
  f.finish('verify', [], ['implement'], [user('Goal'), assistant(call('inspection')), result('inspection', 'Initial source')])
  const previous = f.messages()
  const resumed = fixture(SessionManager.open(f.session.getSessionFile(), cwd))
  resumed.state.workflowState = resumed.session.getBranch().findLast(entry => entry.customType === 'pi-init-workflow').data
  resumed.state.roleRecoveryPending = true
  resumed.append(user('What changed?'))
  const followup = await resumed.runner.emitContext(resumed.messages())
  assert.equal(followup.length, previous.length + 2)
  // JSONL omits undefined SDK fields.
  assert.equal(JSON.stringify(followup.slice(0, -2)), JSON.stringify(previous))
  assert.deepEqual(followup.at(-2), user('What changed?'))
  assert.equal(followup.at(-1).customType, ROLE_RECOVERY_MESSAGE_TYPE)
  assert.deepEqual(resumed.errors, [])
}))

test('oversized automatic summaries omit only uninterrupted successful planning reads tied to the completed plan', async () => {
  const f = fixture()
  const script = { complete: true, calls: [{ name: 'ffgrep', status: 'ok' }] }
  const planning = [
    assistant(call('outside')),
    result('outside', 'Unrelated investigation'),
    user('New request'),
    assistant(call('failed')),
    result('failed', 'Keep failure', { isError: true }),
    assistant(call('source')),
    result('source', 'large planning source '.repeat(10000)),
    assistant(call('lookup', 'architect_codemode')),
    result('lookup', 'Matches', { toolName: 'architect_codemode', nestedCalls: script }),
  ]
  f.finish('task', [], [], planning)
  const ids = messages => messages.filter(message => message.role === 'toolResult').map(message => message.toolCallId)
  await f.runner.emit({ type: 'agent_start' })
  const followup = [...f.messages(), user('Follow up')]
  assert.deepEqual(await f.runner.emitContext(followup), followup)
  const summary = oversizedSummary(f)
  assert.deepEqual(ids(summary), ['outside', 'failed', 'plan', 'task-failed', 'task-sibling', 'task-complete'])
  assert.ok(hasCompleteToolPairs(summary))
  for (const change of ['wrong-plan', 'missing-boundary', 'unsafe-nested', 'different-result']) {
    const source = structuredClone(f.messages())
    if (change === 'wrong-plan')
      source.find(message => message.toolCallId === 'plan').details.workflowId = 'foreign'
    if (change === 'missing-boundary')
      source.splice(source.findIndex(message => message.toolCallId === 'lookup') + 1, 0, user('Separate turn'))
    if (change === 'unsafe-nested')
      source.find(message => message.toolCallId === 'lookup').nestedCalls.calls[0].name = 'write'
    if (change === 'different-result')
      source.find(message => message.toolCallId === 'lookup').content = text('replacement')
    const projected = oversizedSummary(f, source)
    assert.ok(ids(projected).includes('lookup'), change)
  }
  assert.deepEqual(f.errors, [])
})

test('summary omissions never cross user turns, commentary, writes or scripts with unverified reads', () => {
  for (const boundary of [
    [user('Plan the change now')],
    [assistant(...text('Decision'), call('explained')), result('explained', 'Keep explanation')],
    [assistant(call('write', 'write')), result('write', 'Edited', { toolName: 'write' })],
    [assistant(call('script', 'architect_codemode')), result('script', 'No receipts', { toolName: 'architect_codemode' })],
  ]) {
    const f = fixture()
    const prior = [assistant(call('earlier')), result('earlier', 'Earlier read'), ...boundary]
    f.finish('task', [], [], [...prior, assistant(call('recent')), result('recent', 'Planning read')])
    const output = oversizedSummary(f)
    assert.deepEqual(output.slice(0, prior.length), prior)
    assert.equal(output.some(message => message.toolCallId === 'recent'), false)
    assert.deepEqual(f.errors, [])
  }
})

test('without the last request, a report never substitutes the follow-up history', async () => {
  for (const reason of ['over-budget', 'virtual', 'stale', 'wrong-call', 'recovery']) {
    const f = fixture()
    f.append(user('Goal'), assistant(call('outside')), result('outside', 'ordinary '.repeat(2500)))
    const id = f.finish('verify', [], ['implement'])
    if (reason === 'over-budget')
      f.state.currentContext.model = { contextWindow: 32000, maxTokens: 30000 }
    if (reason === 'virtual')
      f.state.currentContext.model.api = 'pi-virtual'
    if (reason === 'stale')
      f.state.workflowState = { ...f.state.workflowState, updatedAt: 42 }
    if (reason === 'recovery')
      f.state.roleRecoveryPending = true
    f.delivery.prepare(reason === 'wrong-call' ? 'implement-complete' : id)
    const report = await f.runner.emitContext(f.messages())
    assert.equal(f.aborted(), true, reason)
    assert.ok(!report.some(message => message.customType === 'pi-init-workflow-delivery-basis'), reason)
    assert.ok(hasCompleteToolPairs(report))
    await f.runner.emit({ type: 'agent_settled', aborted: true })
    assert.equal(f.sent.length, 1)
    assert.deepEqual(f.errors, [])
  }
})

test('a later status query cannot move the completion boundary of a multi-task workflow', async () => {
  const f = fixture()
  f.finish('verify', [], ['implement'])
  const suffix = [
    user('Follow-up'),
    assistant(call('follow-up')),
    result('follow-up', 'Keep this'),
    assistant(call('status', 'task_workflow', { action: 'status' })),
    result('status', 'Completed', { toolName: 'task_workflow', details: structuredClone(f.state.workflowState) }),
  ]
  f.append(...suffix)
  assert.deepEqual(await f.runner.emitContext(f.messages()), f.messages())
  const projected = oversizedSummary(f)
  assert.deepEqual(projected.filter(message => message.role === 'toolResult').map(message => message.toolCallId), [
    'implement-failed',
    'implement-sibling',
    'implement-complete',
    'verify-failed',
    'verify-sibling',
    'verify-complete',
    'follow-up',
    'status',
  ])
  assert.deepEqual(projected.slice(-suffix.length), suffix)
  assert.ok(hasCompleteToolPairs(projected))
  assert.deepEqual(f.errors, [])
})

test('pending recovery keeps the gate, summaries, system changes, failed batches and stop evidence', async () => {
  const f = fixture()
  const summary = { role: 'compactionSummary', summary: 'Prior constraints', tokensBefore: 100000, timestamp: 0 }
  const records = [
    assistant(call('parallel'), call('nested', 'codemode')),
    result('parallel', 'Success'),
    result('nested', 'Unfinished', { toolName: 'codemode', nestedCalls: { calls: [{ status: 'unfinished' }] } }),
    assistant(call('partial', 'codemode')),
    result('partial', 'Partial receipt', { toolName: 'codemode', nestedCalls: { complete: false, calls: [{ status: 'ok' }] } }),
    assistant(call('uncertain', 'codemode')),
    result('uncertain', 'Missing status', { toolName: 'codemode', details: { calls: [{ name: 'edit' }] } }),
    assistant(...text('Important explanation'), call('explained')),
    result('explained', 'Context'),
    assistant(call('unknown')),
    result('unknown', 'Unknown side effect', { details: { outcomeUnknown: true } }),
    assistant(call('unknown-child', 'codemode')),
    result('unknown-child', 'Unknown nested side effect', { toolName: 'codemode', nestedCalls: { complete: true, calls: [{ status: 'ok', outcomeUnknown: true }] } }),
    assistant(call('blocked', 'task_workflow', { action: 'block' })),
    result('blocked', 'Stopped', { toolName: 'task_workflow' }),
    { role: 'system', content: '', sections: { runtime: 'New role' }, timestamp: 3 },
    user('Keep production unchanged'),
  ]
  f.finish('task', records)
  f.state.roleRecoveryPending = true
  const source = f.messages()
  source.unshift(summary)
  const projected = await f.runner.emitContext(source)
  assert.equal(projected.at(-1).customType, ROLE_RECOVERY_MESSAGE_TYPE)
  assert.deepEqual(projected.slice(0, -1), source)
  assert.equal(f.state.roleRecoveryPending, true)
  assert.deepEqual(f.errors, [])
})

test('Pi settles an oversized report once and the next user turn remains executable', () => withTempDirectory(async (cwd) => {
  const f = fixture()
  const completeId = f.finish('task')
  const provider = fauxProvider({ models: [{ id: 'small', contextWindow: 32000, maxTokens: 30000 }] })
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    extensionFactories: [(pi) => {
      pi.registerProvider(provider.provider)
      const view = createRoleContextView(f.state)
      createRoleContextPipeline(pi, f.state, { contextView: view.context })
      const delivery = createWorkflowDelivery(pi, f.state)
      let prepared = false
      pi.on('agent_start', (_event, ctx) => {
        f.state.currentContext = ctx
        if (!prepared)
          prepared = delivery.prepare(completeId)
      })
    }],
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model: provider.getModel(), sessionManager: f.session, settingsManager, resourceLoader, noTools: 'all' })
  try {
    const signals = []
    const reply = (_context, options) => {
      signals.push(options.signal.aborted)
      return fauxAssistantMessage('Ready')
    }
    provider.setResponses([reply, reply])
    await session.prompt('Preserve this constraint. '.repeat(900))
    assert.deepEqual(signals, [])
    assert.equal(f.session.getBranch().filter(entry => entry.customType === 'pi-init-workflow-delivery-report').length, 1)
    await session.prompt('Next question')
    assert.deepEqual(signals, [false])
    assert.equal(f.state.userStopRequested, false)
    assert.equal(f.state.workflowState.status, 'completed')
    assert.equal(f.session.getBranch().filter(entry => entry.customType === 'pi-init-workflow-delivery-report').length, 1)
  }
  finally {
    session.dispose()
  }
}))

function resumedDelivery(model, input, explanation = true) {
  const f = fixture()
  f.append(user('Keep the original constraint'))
  f.finish('task')
  const owner = f.session.getBranch().findLast(entry => entry.message?.role === 'assistant').message
  Object.assign(owner, { provider: model.provider, model: model.id, usage: { ...owner.usage, input, totalTokens: input } })
  const receipt = f.session.getBranch().at(-1).message
  receipt.content = text('验证通过'.repeat(100))
  if (explanation)
    f.append({ ...fauxAssistantMessage('Delivered'), provider: model.provider, model: model.id })
  f.session.appendCustomMessageEntry('pi-init-workflow-delivery-report', 'Report', true, {})
  f.session.appendCustomEntry('pi-init-role-recovery', { status: 'pending', reason: 'resume' })
  f.state.roleRecoveryPending = true
  return f
}

function historyHooks(f) {
  const hooks = new Map()
  registerSourceCompaction({
    on: (name, handler) => hooks.set(name, handler),
    appendEntry: (type, data) => f.session.appendCustomEntry(type, data),
  }, f.state)
  const ctx = { ...f.state.currentContext, isProjectTrusted: () => true }
  const project = (messages = f.messages()) => hooks.get('context_with_system')?.({ messages }, ctx)?.messages ?? messages
  function compact(reason = 'threshold') {
    const branch = f.session.getBranch()
    const firstKeptEntryId = branch[0].id
    hooks.get('session_before_compact')({ reason, preparation: { firstKeptEntryId, tokensBefore: 250000 }, branchEntries: branch }, ctx)
    const id = f.session.appendCompaction('Summary', firstKeptEntryId, 250000)
    hooks.get('session_compact')?.({ reason, compactionEntry: f.session.getEntry(id) }, ctx)
  }
  return { project, compact }
}

test('新压缩只缩短已完成任务的成功读取，历史预览固定且保留来源和完整调用组', () => {
  const f = fixture()
  const script = (id, name, status = 'ok') => [
    assistant(call(id, 'codemode')),
    result(id, '源码内容'.repeat(600), {
      toolName: 'codemode',
      nestedCalls: { complete: true, calls: [{ name, status, id: id + '/1', arguments: {}, durationMs: 1 }] },
    }),
  ]
  f.finish('work', [...script('source', 'read'), ...script('bad', 'read', 'error'), ...script('write', 'edit'), ...script('shell', 'bash'), ...script('lookup', 'devflow_obs_recall')])
  const { project, compact } = historyHooks(f)
  const old = f.messages()
  assert.deepEqual(project(old), old)
  compact()
  const original = structuredClone(f.messages())
  const projected = project()
  assert.equal(projected.length, original.length)
  assert.ok(hasCompleteToolPairs(projected))
  for (const [i, message] of original.entries()) {
    if (message.role === 'toolResult' && ['work', 'source'].includes(message.toolCallId)) {
      assert.match(projected[i].content[0].text, /entry=/)
      assert.ok(projected[i].content[0].text.length < 1000)
    }
    else assert.deepEqual(projected[i], message)
  }
  assert.deepEqual(f.messages(), original)
  f.state.workflowState = undefined
  f.append(user('Follow up'))
  const reopened = historyHooks(f)
  assert.deepEqual(reopened.project().slice(0, projected.length), projected)
  const labeled = structuredClone(original)
  const id = f.session.getBranch().find(e => e.message?.toolCallId === 'source').id
  labeled.find(m => m.toolCallId === 'source').content.push(...text('来源ID=' + id))
  const shown = project(labeled).find(m => m.toolCallId === 'source')
  assert.ok(shown.content[0].text.includes('entry=' + id))
  assert.equal(shown.content.at(-1).text, '来源ID=' + id)
  const visible = structuredClone(original)
  const edited = visible.find(m => m.toolCallId === 'source')
  edited.content = text('Redacted')
  assert.deepEqual(project(visible).find(m => m.toolCallId === 'source'), edited)
  const missing = visible.filter(m => m.toolCallId !== 'work-complete')
  assert.deepEqual(project(missing), missing)
  f.session.appendCompaction('Next summary', f.session.getBranch()[0].id, 250000)
  assert.deepEqual(project(), f.messages())
})

test('压缩后仅引用最终工作流报告里逐字可见的历史字段，验收和验证始终保留', () => {
  const f = fixture()
  f.finish('last', [], ['first'])
  const duplicate = '只读核对约束和来源，保留原始验收证据。'.repeat(8)
  const branch = f.session.getBranch()
  const dispatch = branch.findLast(e => e.customType === 'pi-init-workflow-task')
  dispatch.content = '架构约束：\n- ' + duplicate + '\n- 未在报告中出现\n\n验收标准：\n- ' + duplicate
  const task = branch.find(e => e.message?.toolCallId === 'first-complete').message
  task.content = text('任务完成报告\n   - 摘要：' + duplicate + '\n   - 验证记录：' + duplicate)
  const report = branch.at(-1).message
  report.content = text('工作流完成报告\n   - 摘要：' + duplicate)
  const { compact, project } = historyHooks(f)
  compact()
  const visible = project()
  const earlier = visible.find(m => m.toolCallId === 'first-complete')
  assert.match(earlier.content[0].text, /摘要：\[同工作流完成报告\]/)
  assert.ok(earlier.content[0].text.includes('验证记录：' + duplicate))
  const prompt = visible.findLast(m => m.customType === 'pi-init-workflow-task').content
  assert.match(prompt, /架构约束：\n- \[同工作流完成报告的约束\]\n- 未在报告中出现/)
  assert.ok(prompt.endsWith('验收标准：\n- ' + duplicate))
  assert.deepEqual(visible.find(m => m.toolCallId === 'last-complete'), report)
  const modified = structuredClone(f.messages())
  modified.find(m => m.toolCallId === 'last-complete').content = text('已编辑')
  assert.deepEqual(project(modified), modified)
})

test('手动压缩、旧压缩和无法核对的工作流保留全文', () => {
  for (const reason of ['manual', 'old', 'stale']) {
    const f = fixture()
    f.finish('work')
    const { compact, project } = historyHooks(f)
    if (reason === 'old')
      f.session.appendCompaction('Old', f.session.getBranch()[0].id, 250000)
    else {
      if (reason === 'stale')
        f.state.workflowRestoreError = { code: 'unknown' }
      compact(reason === 'manual' ? 'manual' : 'threshold')
    }
    assert.deepEqual(project(), f.messages())
  }
})

test('恢复压缩只在空闲、同模型、可核验的交付边界尝试，遵守实时阈值与停止状态', async () => {
  const model = { provider: 'test', id: 'same', contextWindow: 272000 }
  const event = { source: 'interactive', text: '下一步' }
  for (const reason of ['local', 'below', 'busy', 'paused', 'queued', 'stopped', 'untrusted', 'edited', 'reload', 'foreign', 'stale', 'disabled', 'override', 'cancel', 'failure']) {
    const f = resumedDelivery(model, reason === 'below' ? 250000 : 255500, false)
    const handlers = new Map()
    registerSourceCompaction({ on: (type, fn) => handlers.set(type, fn) }, f.state)
    const input = handlers.get('input')
    let attempts = 0
    let allowed = 0
    const ctx = {
      sessionManager: f.session,
      model: reason === 'foreign' ? { ...model, provider: 'other' } : model,
      isIdle: () => reason !== 'busy',
      isProjectTrusted: () => reason !== 'untrusted',
      hasPendingMessages: () => reason === 'queued',
      compact({ onError, onComplete }) {
        attempts++
        const settings = { enabled: reason !== 'disabled', reserveTokens: reason === 'override' ? 1000 : 16384 }
        const controller = new AbortController()
        const before = handlers.get('session_before_compact')({
          reason: 'manual',
          signal: controller.signal,
          branchEntries: f.session.getBranch(),
          preparation: { settings },
        }, ctx)
        if (before?.cancel)
          return onError(new Error('cancelled'))
        allowed++
        if (reason === 'cancel')
          controller.abort()
        if (reason === 'failure' || reason === 'cancel')
          return onError(new Error('failed'))
        onComplete()
      },
    }
    if (reason === 'paused')
      f.state.workflowState.status = 'paused'
    if (reason === 'stopped')
      f.state.userStopRequested = true
    if (reason === 'edited')
      f.append(user('Additional constraints'))
    if (reason === 'reload')
      f.session.appendCustomEntry('pi-init-role-recovery', { status: 'pending', reason: 'reload' })
    if (reason === 'stale')
      f.state.workflowState = { ...f.state.workflowState, updatedAt: 999 }
    const original = structuredClone(f.session.getBranch())
    for (const ignore of [{ source: 'extension' }, { streamingBehavior: 'steer' }, { text: '/compact' }])
      await input({ ...event, ...ignore }, ctx)
    assert.equal(attempts, 0)
    const result = await input(event, ctx)
    assert.equal(result?.action, reason === 'cancel' ? 'handled' : undefined, reason)
    assert.deepEqual(f.session.getBranch(), original)
    assert.equal(f.state.roleRecoveryPending, true)
    f.session.appendCustomEntry('unrelated', {})
    await input(event, ctx)
    assert.equal(attempts, Number(['local', 'disabled', 'override', 'failure', 'cancel'].includes(reason)), reason)
    assert.equal(allowed, Number(['local', 'failure', 'cancel'].includes(reason)), reason)
    assert.equal(handlers.get('session_before_compact')({ reason: 'manual' }, ctx), undefined)
  }
})

test('恢复已完成长工作流时先用 Pi 摘要，首次追问只发送一次并保留确认门', () => withTempDirectory(async (cwd) => {
  const provider = fauxProvider()
  const model = provider.getModel()
  const f = resumedDelivery(model, model.contextWindow - 16384 - 200)
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 40 } }, { projectTrusted: true })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    extensionFactories: [pi => pi.registerProvider(provider.provider), pi => registerSourceCompaction(pi, f.state)],
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, sessionManager: f.session, settingsManager, resourceLoader, noTools: 'all' })
  try {
    const requests = []
    const reply = (context) => {
      requests.push(JSON.stringify(context.messages))
      return fauxAssistantMessage('Summary ready')
    }
    provider.setResponses([reply, reply, reply])
    await session.prompt('What failed?')
    assert.equal(f.session.getBranch().filter(entry => entry.type === 'compaction').length, 1)
    assert.ok(requests.length >= 2)
    assert.match(requests[0], /Keep the original constraint/)
    assert.equal(requests.filter(request => request.includes('What failed?')).length, 1)
    assert.doesNotMatch(requests.at(-1), /large source/)
    assert.match(requests.at(-1), /Summary ready/)
    assert.equal(f.state.roleRecoveryPending, true)
  }
  finally {
    session.dispose()
  }
}))

test('Pi overflow recovery excludes finished tool traffic from the summary before sending the follow-up', () => withTempDirectory(async (cwd) => {
  const f = fixture()
  f.append(user('Keep the original constraint'))
  f.finish('task')
  const provider = fauxProvider()
  const model = provider.getModel()
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 40 } })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    extensionFactories: [pi => pi.registerProvider(provider.provider), pi => registerSourceCompaction(pi, f.state)],
  })
  await resourceLoader.reload()
  f.append(user('Recent messages '.repeat(30)))
  const last = fauxAssistantMessage('Completed')
  const input = model.contextWindow + 1000
  f.append({ ...last, usage: { ...last.usage, input, totalTokens: input } })
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, sessionManager: f.session, settingsManager, resourceLoader, noTools: 'all' })
  try {
    const requests = []
    const reply = (context) => {
      requests.push(JSON.stringify(context.messages))
      return fauxAssistantMessage('Ready')
    }
    provider.setResponses([reply, reply])
    await session.prompt('What failed?')
    assert.equal(requests.length, 2)
    assert.equal(requests[0].includes('large source'), false)
    assert.match(requests[0], /Keep the original constraint/)
    assert.match(requests[0], /Check failed/)
    assert.match(requests[0], /Verification details/)
    assert.match(requests[1], /Recent messages/)
    assert.match(requests[1], /What failed/)
    assert.equal(f.session.getBranch().filter(entry => entry.type === 'compaction').length, 1)
    assert.ok(f.session.getBranch().some(entry => entry.message?.toolCallId === 'task'))
  }
  finally {
    session.dispose()
  }
}))

test('only oversized automatic summaries omit original pairs, retaining direct and nested edits across a split turn', () => {
  const f = fixture()
  const nested = { name: 'edit', status: 'ok', id: 'batch/1', arguments: {}, durationMs: 1 }
  const edits = [
    assistant(call('batch', 'codemode')),
    result('batch', 'Nested edit', { toolName: 'codemode', nestedCalls: { complete: true, calls: [nested] } }),
    assistant(call('legacy', 'codemode')),
    result('legacy', 'Embedded edit', { toolName: 'codemode', details: { calls: [nested] } }),
    assistant(call('write', 'write')),
    result('write', 'Direct write', { toolName: 'write' }),
  ]
  f.finish('task', edits)
  let beforeCompact
  registerSourceCompaction({ on: (_, handler) => {
    beforeCompact = handler
  } }, f.state)
  const [handoff, owner, receipt] = f.messages()
  function prepare(overrides, pair = [owner, receipt]) {
    const preparation = { messagesToSummarize: [handoff, ...edits], turnPrefixMessages: [user('Keep'), ...pair], tokensBefore: 300000, firstKeptEntryId: 'recent' }
    beforeCompact({ reason: 'threshold', preparation, branchEntries: f.session.getBranch(), ...overrides }, f.state.currentContext)
    return preparation
  }
  for (const options of [{ reason: 'threshold' }, { reason: 'overflow', willRetry: true }]) {
    const prepared = prepare(options)
    assert.deepEqual(prepared.messagesToSummarize, [handoff, ...edits])
    assert.deepEqual(prepared.turnPrefixMessages, [user('Keep')])
    assert.equal(prepared.firstKeptEntryId, 'recent')
  }
  for (const options of [{ reason: 'manual' }, { signal: AbortSignal.abort() }, { customInstructions: 'Keep all tools' }, { branchEntries: f.session.getBranch().slice(0, -1) }])
    assert.equal(prepare(options).turnPrefixMessages.length, 3)
  assert.equal(prepare({}, [owner, structuredClone(receipt)]).turnPrefixMessages.length, 3)
  f.state.currentContext.model.contextWindow = 500000
  assert.equal(prepare({}).turnPrefixMessages.length, 3)
})

test('unverifiable handoffs, snapshots or completion pairs preserve the full summary input', () => {
  for (const problem of ['missing-anchor', 'duplicate-anchor', 'wrong-attempt', 'future-anchor', 'missing-result', 'stale-snapshot', 'status-call', 'other-call', 'aborted', 'stale-receipt', 'failed-complete', 'foreign-session', 'restore-error']) {
    const f = fixture()
    f.finish('task')
    if (problem === 'future-anchor')
      f.session.getBranch()[0].details.recoveryGeneration = 50
    const source = structuredClone(f.messages())
    if (problem === 'missing-anchor')
      source.shift()
    if (problem === 'duplicate-anchor')
      source.unshift(structuredClone(source[0]))
    if (problem === 'wrong-attempt')
      source[0].details.attemptId = 'other'
    if (problem === 'missing-result')
      source.splice(2, 1)
    if (problem === 'stale-snapshot')
      f.state.workflowState = { ...f.state.workflowState, updatedAt: 42 }
    if (problem === 'status-call')
      source.at(-3).content[1].arguments.action = 'status'
    if (problem === 'other-call') {
      source.at(-3).content[1].arguments.action = 'status'
      source.at(-3).content[0] = call('other', 'task_workflow', { action: 'complete' })
      source[source.length - 2] = { ...source.at(-1), toolCallId: 'other' }
    }
    if (problem === 'aborted')
      source.at(-3).stopReason = 'aborted'
    if (problem === 'stale-receipt')
      source.at(-1).details.updatedAt++
    if (problem === 'failed-complete')
      source.at(-1).isError = true
    if (problem === 'foreign-session')
      f.state.workflowState = { ...f.state.workflowState, sessionId: 'another' }
    if (problem === 'restore-error')
      f.state.workflowRestoreError = { code: 'UNVERIFIED', message: 'unavailable' }
    const before = structuredClone(source)
    const output = oversizedSummary(f, source)
    assert.equal(output.length, before.length, problem)
    assert.deepEqual(output, before, problem)
    assert.deepEqual(f.errors, [])
  }
})

test('after native compaction, follow-ups keep the remaining transcript until the next oversized summary', async () => {
  const f = fixture()
  f.finish('earlier')
  f.finish('latest')
  const source = f.messages()
  const prior = source.slice(1, source.findIndex((message, index) => index > 0 && message.customType === 'pi-init-workflow-task'))
  const summary = { role: 'compactionSummary', summary: 'Earlier constraints', tokensBefore: 500000, timestamp: 0 }
  const remaining = [summary, ...source.slice(1), user('Continue')]
  assert.deepEqual(await f.runner.emitContext(remaining), remaining)
  const output = oversizedSummary(f, remaining)
  assert.equal(output.some(message => message.toolCallId === 'latest'), false)
  assert.deepEqual(output.slice(0, 1 + prior.length), [summary, ...prior])
  assert.deepEqual(f.errors, [])
})
