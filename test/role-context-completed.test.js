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

const text = value => [{ type: 'text', text: value }]
const call = (id, name = 'read', args = {}) => ({ type: 'toolCall', id, name, arguments: args })
const assistant = (...content) => fauxAssistantMessage(content, { stopReason: 'toolUse', timestamp: 1 })
const result = (id, content, options) => ({ role: 'toolResult', toolName: 'read', toolCallId: id, content: text(content), isError: false, timestamp: 2, ...options })
const user = content => ({ role: 'user', content, timestamp: 3 })

function fixture() {
  const session = SessionManager.inMemory()
  const ctx = { sessionManager: session, model: { contextWindow: 272000 } }
  const state = createExtensionRuntimeState()
  state.currentContext = ctx
  const handlers = new Map()
  const pi = { on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler])
  }, sendMessage() {} }
  const errors = []
  const runner = new ExtensionRunner([{ path: 'completed', handlers }], {}, process.cwd(), session, {})
  runner.createContext = () => ctx
  runner.onError(error => errors.push(error))
  const view = createRoleContextView(state)
  createRoleContextPipeline(pi, state, { contextView: view.context })
  const delivery = createWorkflowDelivery(pi, state, view.isCompletedView)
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
  return { session, state, runner, errors, append, messages, finish, delivery }
}

test('SDK follow-ups keep delivery evidence without restoring tool traffic from either finished workflow', async () => {
  const f = fixture()
  f.append(user('Original constraint'))
  f.finish('first')
  f.append({ ...assistant(...text('First answer')), stopReason: 'stop' }, user('Ordinary question'), assistant(call('ordinary')), result('ordinary', 'Unrelated answer'))
  f.delivery.prepare(f.finish('second'))
  const report = await f.runner.emitContext(f.messages())
  assert.equal(report.at(-1).customType, 'pi-init-workflow-delivery-basis')
  const answer = { ...assistant(...text('Final answer')), stopReason: 'stop' }
  f.append(answer)
  await f.runner.emit({ type: 'message_end', message: answer })
  await f.runner.emit({ type: 'agent_settled' })
  await f.runner.emit({ type: 'input', source: 'interactive', text: 'What failed?' })
  await f.runner.emit({ type: 'agent_start' })
  f.append(user('What failed?'))
  const source = f.messages()
  const before = structuredClone(source)
  const followup = await f.runner.emitContext(source)
  assert.deepEqual(f.errors, [])
  assert.deepEqual(report.slice(0, -1), followup.slice(0, -2), 'share history through complete, without the report-only instructions')
  assert.equal(followup.some(message => message.toolCallId === 'second'), false)
  assert.deepEqual(followup.filter(message => message.role === 'toolResult').map(message => message.toolCallId), [
    'first-failed',
    'first-sibling',
    'first-complete',
    'ordinary',
    'second-failed',
    'second-sibling',
    'second-complete',
  ])
  assert.deepEqual(followup.filter(message => message.role === 'user'), source.filter(message => message.role === 'user'))
  assert.deepEqual(followup.filter(message => message.role === 'custom').map(message => message.customType), ['unknown-outcome', 'unknown-outcome'])
  assert.deepEqual(followup.slice(-2), [answer, user('What failed?')])
  assert.ok(hasCompleteToolPairs(followup))
  assert.deepEqual(source, before)
  const projections = []
  f.state.currentContext.model = { contextWindow: 32000, maxTokens: 30000 }
  f.state.traceHandoff = (_ctx, event, data) => {
    if (event === 'context.projected')
      projections.push(data)
  }
  const suffix = [assistant(call('new')), result('new', 'new source '.repeat(20000)), user('Fix that')]
  f.append(...suffix)
  assert.deepEqual(await f.runner.emitContext(f.messages()), [...followup, ...suffix])
  assert.equal(projections.at(-1).overBudget, true)
  assert.equal(projections.at(-1).reason, 'sdk-token-budget')
  assert.deepEqual(f.messages(), [...before, ...suffix])
})

test('the shared prefix omits only uninterrupted successful planning reads tied to the completed plan', async () => {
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
  f.delivery.prepare(f.finish('task', [], [], planning))
  const report = await f.runner.emitContext(f.messages())
  const ids = messages => messages.filter(message => message.role === 'toolResult').map(message => message.toolCallId)
  assert.deepEqual(ids(report), ['outside', 'failed', 'plan', 'task-failed', 'task-sibling', 'task-complete'])
  await f.runner.emit({ type: 'agent_start' })
  const followup = await f.runner.emitContext([...f.messages(), user('Follow up')])
  assert.deepEqual(report.slice(0, -1), followup.slice(0, -1))
  assert.ok(hasCompleteToolPairs(followup))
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
    const projected = await f.runner.emitContext(source)
    assert.ok(ids(projected).includes('lookup'), change)
  }
  assert.deepEqual(f.errors, [])
})

test('planning queries never cross user turns, commentary, writes or scripts with unverified reads', async () => {
  for (const boundary of [
    [user('Plan the change now')],
    [assistant(...text('Decision'), call('explained')), result('explained', 'Keep explanation')],
    [assistant(call('write', 'write')), result('write', 'Edited', { toolName: 'write' })],
    [assistant(call('script', 'architect_codemode')), result('script', 'No receipts', { toolName: 'architect_codemode' })],
  ]) {
    const f = fixture()
    const prior = [assistant(call('earlier')), result('earlier', 'Earlier read'), ...boundary]
    f.finish('task', [], [], [...prior, assistant(call('recent')), result('recent', 'Planning read')])
    const output = await f.runner.emitContext(f.messages())
    assert.deepEqual(output.slice(0, prior.length), prior)
    assert.equal(output.some(message => message.toolCallId === 'recent'), false)
    assert.deepEqual(f.errors, [])
  }
})

test('only a verified completion with room for the report can use the follow-up history', async () => {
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
    assert.equal(report.some(message => message.toolCallId === 'outside'), false, reason)
    assert.equal(report.at(-1).customType, 'pi-init-workflow-delivery-basis')
    assert.ok(report.some(message => message.toolCallId === id))
    assert.ok(hasCompleteToolPairs(report))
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
  const projected = await f.runner.emitContext(f.messages())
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
  assert.equal(projected.some(message => message.toolCallId === 'task'), false)
  assert.deepEqual(projected.slice(0, records.length + 1), [summary, ...records])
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
      const delivery = createWorkflowDelivery(pi, f.state, view.isCompletedView)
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

test('unverifiable handoffs, snapshots or completion pairs preserve the full input', async () => {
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
    const output = await f.runner.emitContext(source)
    assert.equal(output.length, before.length, problem)
    assert.deepEqual(output, before, problem)
    assert.deepEqual(f.errors, [])
  }
})

test('a native summary can replace an earlier handoff without hiding newer verified boundaries', async () => {
  const f = fixture()
  f.finish('earlier')
  f.finish('latest')
  const source = f.messages()
  const prior = source.slice(1, source.findIndex((message, index) => index > 0 && message.customType === 'pi-init-workflow-task'))
  const summary = { role: 'compactionSummary', summary: 'Earlier constraints', tokensBefore: 500000, timestamp: 0 }
  const output = await f.runner.emitContext([summary, ...source.slice(1), user('Continue')])
  assert.equal(output.some(message => message.toolCallId === 'latest'), false)
  assert.deepEqual(output.slice(0, 1 + prior.length), [summary, ...prior])
  assert.deepEqual(f.errors, [])
})
