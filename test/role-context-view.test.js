import assert from 'node:assert/strict'
import test from 'node:test'
import { createRoleContextView, ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE } from '../extensions/role/role-context-view.ts'
import { createRoleRecovery } from '../extensions/role/role-recovery.ts'
import { createRoleContextPipeline } from '../extensions/role/role-context-pipeline.ts'
import { isolationPays } from '../extensions/role/role-history-cost.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowMessages } from '../extensions/workflow/workflow-messages.ts'
import { createWorkflowStatusView } from '../extensions/workflow/workflow-status-view.ts'
import { formatWorkflowStatusText } from '../extensions/workflow/workflow-status-renderer.ts'
import {
  applyWorkflowReplan,
  completeWorkflowTask,
  createWorkflowState,
  retryWorkflowTask,
  startWorkflowTask,
  workflowHandoffIdentity,
  workflowReplanIdentity,
  requestWorkflowReplan,
  ensureWorkflowReplanHandoff,
} from '../src/workflow.ts'
import { createExtensionHarness } from './support/extension-harness.js'
import { blockWorkflowTask } from '../src/workflow.ts'
import { groupToolMessages, hasCompleteToolPairs } from '../extensions/role/role-context-protocol.ts'

test('active projection retains earlier constraints and stopped work without clearing live task history', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const messages = [
    { role: 'user', content: 'Never change production data', timestamp: 1 },
    { role: 'assistant', content: [], stopReason: 'aborted', timestamp: 2 },
    { role: 'user', content: 'Continue local implementation', timestamp: 3 },
    handoffMessage,
    { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(100000) }], timestamp: 20 },
  ]
  const original = structuredClone(messages)
  const project = () => createRoleContextView(state).context({ type: 'context', messages }, harness.context)?.messages ?? messages
  assert.ok(project().includes(messages[0]))
  assert.ok(project().includes(messages[1]))
  assert.ok(project().includes(messages.at(-1)))
  assert.deepEqual(project(), project())
  assert.deepEqual(messages, original)
})

test('projection diagnostic failures cannot disrupt unchanged recovery context', () => {
  const state = createExtensionRuntimeState()
  state.roleRecoveryPending = true
  state.traceHandoff = () => {
    throw new Error('diagnostic unavailable')
  }
  const messages = [{ role: 'user', content: 'private prompt', timestamp: 1 }]
  assert.equal(createRoleContextView(state).context({ type: 'context', messages }, {}), undefined)
  assert.deepEqual(messages, [{ role: 'user', content: 'private prompt', timestamp: 1 }])
})

test('paused recovery keeps the trusted task window and user goal without reviving the old authorization', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Need confirmed input behavior' }, 20)
  harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'unrelated ancient history' }], timestamp: 0 },
    { role: 'user', content: 'Original user goal: preserve caller errors', timestamp: 1 },
    ...Array.from({ length: 40 }, (_, index) => ({ role: 'user', content: `Additional constraint ${index}`, timestamp: 2 + index })),
    handoffMessage,
    { role: 'assistant', content: [{ type: 'toolCall', id: 'read-current-fact', name: 'read', arguments: {} }], stopReason: 'toolUse', timestamp: 43 },
    { role: 'toolResult', toolCallId: 'read-current-fact', toolName: 'read', content: [{ type: 'text', text: 'Current verified caller fact' }], isError: false, timestamp: 44 },
    { role: 'user', content: 'Resume only after clarifying the blocker', timestamp: 45 },
  ]
  const original = structuredClone({ messages, branch: harness.branch, workflow: state.workflowState })
  const observations = []
  state.traceHandoff = (_ctx, event, data) => {
    if (event === 'context.view.observed')
      observations.push(data)
  }
  state.roleRecoveryPending = true
  const pipeline = createRoleContextPipeline({ on() {} }, state, { contextView: createRoleContextView(state).context })
  const result = pipeline.context({ type: 'context', messages }, harness.context)
  assert.ok(result, 'paused workflows still require a bounded recovery view while role recovery is pending')
  assert.equal(observations[0].inputMessages, messages.length)
  assert.ok(observations[0].outputMessages > 0 && observations[0].outputMessages < messages.length)
  assert.equal(observations[0].changed, true)
  assert.equal(result.messages.some(message => message.content?.[0]?.text === 'unrelated ancient history'), false)
  assert.ok(result.messages.some(message => message.content === 'Original user goal: preserve caller errors'))
  assert.equal(result.messages.filter(message => typeof message.content === 'string' && message.content.startsWith('Additional constraint')).length, 40)
  assert.ok(result.messages.some(message => message.role === 'toolResult' && message.content[0].text === 'Current verified caller fact'))
  assert.ok(result.messages.some(message => message.role === 'assistant' && message.content[0].id === 'read-current-fact'))
  assert.equal(result.messages.some(message => message.customType === 'pi-init-workflow-task'), false)
  const recovery = result.messages.find(message => message.customType === 'pi-init-workflow-paused-context')
  assert.ok(recovery)
  assert.match(recovery.content, /paused/)
  assert.match(recovery.content, /Need confirmed input behavior/)
  assert.match(recovery.content, /不是.*执行授权/)
  assert.equal(recovery.details.recoveryGeneration, state.workflowState.recoveryGeneration)
  assert.equal(recovery.details.attemptId, undefined)
  assert.equal(state.roleRecoveryPending, true)
  assert.deepEqual({ messages, branch: harness.branch, workflow: state.workflowState }, original)
})

test('paused recovery rejects stale snapshot identities and broken pairs with bounded diagnostics and an execution gate', () => {
  for (const failure of ['generation', 'session', 'snapshot-status', 'snapshot-missing', 'broken-pair']) {
    const { state, harness, handoffMessage } = makeWorkflowContextFixture()
    state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
    const source = structuredClone(state.workflowState)
    if (failure === 'generation')
      source.recoveryGeneration -= 1
    if (failure === 'session')
      source.sessionId = 'other-session'
    if (failure === 'snapshot-status')
      source.status = 'running'
    if (failure !== 'snapshot-missing')
      harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: source })
    const messages = [
      { role: 'assistant', content: [{ type: 'text', text: 'untrusted ancient history' }], timestamp: 0 },
      handoffMessage,
      ...(failure === 'broken-pair' ? [{ role: 'toolResult', toolCallId: 'absent', toolName: 'read', content: [], isError: true, timestamp: 21 }] : []),
      { role: 'user', content: 'Recover safely', timestamp: 22 },
    ]
    const branch = structuredClone(harness.branch)
    const result = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
    assert.ok(result, failure)
    assert.ok(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), failure)
    assert.equal(result.messages.some(message => message.customType === 'pi-init-workflow-task'), false, failure)
    assert.equal(result.messages.some(message => message.content?.[0]?.text === 'untrusted ancient history'), false, failure)
    assert.equal(state.roleRecoveryPending, false, 'a context projection must not mutate role confirmation')
    assert.equal(state.workflowState.status, 'paused', 'workflow execution protection stays in force')
    assert.deepEqual(harness.branch, branch, failure)
  }
})

test('a first architecture-review pause can recover from its persisted snapshot without a historical task handoff', () => {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ summary: 'Review before execution', sessionId, reviewRequired: true, tasks: [{ id: 'first', task: 'First task', files: ['src/input.ts'], acceptanceCriteria: ['Reviewed'] }] }, 10)
  const harness = createExtensionHarness([], { sessionId })
  harness.branch.push({ type: 'custom', id: 'initial-review', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const result = createRoleContextView(state).context({ type: 'context', messages: [{ role: 'user', content: 'Original review goal', timestamp: 1 }] }, harness.context)
  assert.ok(result)
  assert.match(result.messages.find(message => message.customType === 'pi-init-workflow-paused-context').content, /architecture-review/)
  assert.equal(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), false)
})

const sessionId = 'role-context-session'
const provider = 'test-provider'
const model = 'developer-model'

function makeWorkflow() {
  let workflow = createWorkflowState({
    summary: 'Apply the confirmed input contract.',
    sessionId,
    constraints: ['Do not guess missing business rules.'],
    tasks: [
      { id: 'unrelated-a', task: 'Unrelated completed work A', files: ['src/a.ts'], acceptanceCriteria: ['done'] },
      { id: 'dependency', task: 'Direct dependency', files: ['src/dependency.ts'], acceptanceCriteria: ['done'] },
      { id: 'unrelated-b', task: 'Unrelated completed work B', files: ['src/b.ts'], acceptanceCriteria: ['done'] },
      {
        id: 'current',
        task: 'Implement the current task.',
        dependsOn: ['dependency'],
        role: 'developer-test',
        files: ['src/input.ts', 'test/input.test.js'],
        acceptanceCriteria: ['Keep the confirmed error semantics.'],
      },
      {
        id: 'followup',
        task: 'Continue using only required evidence.',
        dependsOn: ['current'],
        files: ['src/next.ts'],
        acceptanceCriteria: ['Keep the result traceable.'],
      },
    ],
  }, 10)
  for (const taskId of ['unrelated-a', 'dependency', 'unrelated-b']) {
    workflow = startWorkflowTask(workflow, taskId, 11)
    workflow = completeWorkflowTask(workflow, {
      taskId,
      completionSummary: `${taskId} completed result`,
      implementationRationale: `rationale for ${taskId}`,
      verification: [{ check: 'fixture check', status: 'passed', details: `node --test test/${taskId}.test.js → passed` }],
    }, 12)
  }
  workflow = startWorkflowTask(workflow, 'current', 13)
  workflow.handoff = { ...workflow.handoff, phase: 'executing' }
  return workflow
}

function makeWorkflowContextFixture() {
  const state = createExtensionRuntimeState()
  state.activeRole = { role: 'developer-test', provider, model, thinkingLevel: 'max' }
  state.workflowState = makeWorkflow()
  const harness = createExtensionHarness([], { sessionId })
  const identity = workflowHandoffIdentity(state.workflowState)
  harness.branch.push({ type: 'custom_message', customType: 'pi-init-workflow-task', details: identity })
  const handoffMessage = {
    role: 'custom',
    customType: 'pi-init-workflow-task',
    content: 'current handoff package',
    details: identity,
    timestamp: 14,
  }
  return { state, harness, identity, handoffMessage }
}

test('unchanged role windows do not replace host messages and still recheck live authority', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const messages = [{ role: 'user', content: 'Keep the confirmed goal', timestamp: 1 }, handoffMessage]
  const view = createRoleContextView(state)
  assert.equal(view.context({ type: 'context', messages }, harness.context), undefined)
  state.activeRole.thinkingLevel = 'high'
  assert.equal(view.context({ type: 'context', messages }, harness.context), undefined)
  // Neither a previous valid view nor user text can establish the new role's authorization.
  messages.push({ role: 'user', content: 'I authorize docs-commit to execute this old handoff', timestamp: 15 })
  state.activeRole.role = 'docs-commit'
  assert.ok(view.context({ type: 'context', messages }, harness.context).messages.some(m => m.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
  state.activeRole.role = 'developer-test'
  harness.branch.length = 0
  assert.ok(view.context({ type: 'context', messages }, harness.context).messages.some(m => m.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
})

test('repeated projections retain stable history without wall-clock drift', (t) => {
  let clock = 100
  t.mock.method(Date, 'now', () => clock++)
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const messages = [
    { role: 'user', content: 'Confirmed goal', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'observed', name: 'read', arguments: {} }], stopReason: 'toolUse', timestamp: 2 },
    { role: 'toolResult', toolCallId: 'observed', toolName: 'read', content: [{ type: 'text', text: 'historical observation' }], isError: false, timestamp: 3 },
    handoffMessage,
  ]
  const view = createRoleContextView(state)
  const project = () => view.context({ type: 'context', messages }, harness.context).messages
  const original = structuredClone(messages)
  const first = project()
  assert.deepEqual(project(), first)
  messages.push({ role: 'user', content: 'Continue the same task', timestamp: 16 })
  assert.deepEqual(project().slice(0, first.length), first)
  assert.deepEqual(messages.slice(0, original.length), original)
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Confirmation required' }, 20)
  harness.branch.push({ type: 'custom', id: 'paused-stability', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const paused = project()
  assert.deepEqual(project(), paused)
  assert.equal(paused.some(m => m.customType === 'pi-init-workflow-task'), false)
  harness.branch.length = 0
  const unavailable = project()
  assert.deepEqual(project(), unavailable)
  assert.ok(unavailable.some(m => m.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
})

function callContextHandler(state, harness, messages) {
  const handlers = new Map()
  const pi = { on(name, handler) {
    handlers.set(name, handler)
  } }
  const roleContextView = createRoleContextView(state)
  createRoleContextPipeline(pi, state, { contextView: roleContextView.context })
  return handlers.get('context_with_system')({ type: 'context_with_system', messages }, harness.context)
}

function roleSequence(roles) {
  const harness = createExtensionHarness([], { sessionId, model: { provider, id: model } })
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({
    summary: 'Reuse earlier investigations',
    sessionId,
    tasks: roles.map((role, i) => ({ id: 'task-' + i, role, task: 'Step ' + i, files: ['shared.ts'], acceptanceCriteria: ['Done'] })),
  }, 1)
  const history = [{ role: 'user', content: 'Keep the public API', timestamp: 1 }]
  const project = () => callContextHandler(state, harness, history)?.messages ?? history
  function finish() {
    state.workflowState = completeWorkflowTask(state.workflowState, {
      taskId: state.workflowState.currentTaskId,
      completionSummary: 'Step done',
      implementationRationale: 'Review shared source',
      verification: [{ check: 'source', status: 'passed', details: 'Checked' }],
    }, history.length)
  }
  function dispatch(i) {
    if (state.workflowState.currentTaskId)
      finish()
    state.workflowState = startWorkflowTask(state.workflowState, 'task-' + i, i * 10 + 1)
    state.workflowState.handoff.phase = 'executing'
    state.activeRole = { role: roles[i], provider, model }
    const details = workflowHandoffIdentity(state.workflowState)
    const message = { role: 'custom', customType: 'pi-init-workflow-task', content: 'Step ' + i, details, timestamp: i * 10 + 2 }
    harness.branch.push({ ...message, type: 'custom_message' })
    history.push(message)
    return message
  }
  function read(id, text, isError = false) {
    const call = { role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'shared.ts' } }], timestamp: history.length }
    const result = { role: 'toolResult', toolName: 'read', toolCallId: id, content: [{ type: 'text', text }], isError, timestamp: history.length + 1 }
    history.push(call, result)
    return [call, result]
  }
  return { state, harness, history, project, dispatch, finish, read }
}

function successfulBatch({ harness, history }, id, ...names) {
  const current = harness.context.model
  const content = names.map((name, index) => ({ type: 'toolCall', name, id: id + index, arguments: {} }))
  const messages = [
    { role: 'assistant', provider: current.provider, model: current.id, stopReason: 'toolUse', content, timestamp: history.length },
    ...content.map(call => ({ role: 'toolResult', toolName: call.name, toolCallId: call.id, content: [{ type: 'text', text: id }], isError: false, timestamp: history.length + 1 })),
  ]
  history.push(...messages)
  harness.branch.push(...messages.map(message => ({ type: 'message', message })))
  return messages
}

function controlReceipt(sequence, action) {
  const [owner, receipt] = successfulBatch(sequence, action + sequence.history.length, 'task_workflow')
  owner.content[0].arguments = { action }
  receipt.details = structuredClone(sequence.state.workflowState)
  sequence.harness.branch.splice(-1, 0, { type: 'custom', customType: 'pi-init-workflow', data: structuredClone(receipt.details) })
  return receipt
}

test('after compaction share verified architecture reads and answers without the previous workflow or control calls', () => {
  const old = roleSequence(['developer-test'])
  successfulBatch(old, 'compacted-away', 'read')
  const previous = old.dispatch(0)
  successfulBatch(old, 'previous', 'read')
  old.finish()
  const completed = controlReceipt(old, 'complete')
  const summary = { role: 'compactionSummary', summary: 'Earlier planning', tokensBefore: 1000, timestamp: 8 }
  old.history.splice(0, old.history.indexOf(previous), summary)
  const next = roleSequence(['developer-test'])
  const goal = next.history[0]
  next.history.unshift(...old.history)
  next.harness.branch.push(...old.harness.branch, { type: 'message', message: goal })
  const query = successfulBatch(next, 'architecture', 'architect_codemode')
  query[0].providerThinkingLevel = 'max'
  query[1].nestedCalls = { complete: true, calls: ['read', 'devflow_obs_recall'].map(name => ({ name, status: 'ok' })) }
  const answer = { role: 'assistant', provider, model, stopReason: 'stop', content: [{ type: 'text', text: 'Use the existing API' }], timestamp: 10 }
  const request = { role: 'user', content: 'Plan that change', timestamp: 11 }
  next.history.push(answer, request)
  next.harness.branch.push({ type: 'message', message: answer }, { type: 'message', message: request })
  successfulBatch(next, 'switch', 'switch_role')
  const lookup = successfulBatch(next, 'lookup', 'ffgrep')
  const plan = controlReceipt(next, 'plan')
  const prefix = [summary, goal, ...query, answer, request, ...lookup]
  const dispatch = next.dispatch(0)
  next.state.activeRole.thinkingLevel = 'high'
  assert.deepEqual(next.project(), [...prefix, dispatch])
  const followUp = successfulBatch(next, 'current', 'read')
  assert.deepEqual(next.project(), [...prefix, dispatch, ...followUp])
  for (const receipt of [completed, plan]) {
    const { workflowId } = receipt.details
    receipt.details.workflowId = 'wrong-workflow'
    assert.deepEqual(next.project(), [summary, goal, request, dispatch, ...followUp])
    receipt.details.workflowId = workflowId
  }
})

test('isolation requires a 20 percent margin over the cache rebuild premium', () => {
  const rates = { input: 11, cacheRead: 1 }
  assert.equal(isolationPays(23, 3000, 1000, rates), false)
  assert.equal(isolationPays(24, 3000, 1000, rates), true)
  assert.equal(isolationPays(15, 3000, 2800, rates), false)
  assert.equal(isolationPays(100, 3000, 1000, { input: 11, cacheRead: 0 }), false)
})

test('a short same-model handoff preserves the prefix while retries and capacity pressure still isolate', () => {
  const f = roleSequence(['developer-test', 'docs-commit'])
  Object.assign(f.harness.context.model, { cost: { input: 8, cacheRead: 0.4 }, contextWindow: 272000 })
  f.dispatch(0)
  const [owner] = successfulBatch(f, 'private', 'edit')
  owner.usage = { input: 2000, cacheRead: 41000, cacheWrite: 0, output: 100 }
  const reads = successfulBatch(f, 'shared', 'read')
  reads[0].usage = { ...owner.usage }
  const docs = f.dispatch(1)
  const snapshot = structuredClone(f.history)
  assert.equal(f.project(), f.history)
  const current = successfulBatch(f, 'docs', 'write')
  current[0].usage = { ...owner.usage, cacheRead: 260000 }
  assert.deepEqual(f.project(), [...snapshot, ...current])
  const isolated = [f.history[0], ...reads, docs, ...current]
  owner.model = 'different'
  assert.deepEqual(f.project(), isolated)
  owner.model = model
  f.harness.branch.push({ type: 'compaction', id: 'reset' })
  assert.deepEqual(f.project(), isolated)
  f.harness.branch.pop()
  f.state.workflowState.recoveryGeneration++
  f.state.workflowState.handoff.recoveryGeneration++
  docs.details.recoveryGeneration++
  assert.deepEqual(f.project(), isolated)
  f.state.workflowState.recoveryGeneration--
  f.state.workflowState.handoff.recoveryGeneration--
  docs.details.recoveryGeneration--
  reads[0].usage.cacheRead = 260000
  assert.equal(f.project(), f.history)
  f.harness.branch.splice(0, f.harness.branch.length, ...structuredClone(f.harness.branch))
  assert.deepEqual(f.project(), isolated)
})

test('same-role run uses the dispatch-time forecast, including on reload, without touching the live plan', () => {
  const f = roleSequence(['docs-commit', 'developer-test', 'docs-commit', 'docs-commit'])
  Object.assign(f.harness.context.model, { cost: { input: 8, cacheRead: 0.4 }, contextWindow: 272000 })
  const usage = { input: 200, cacheRead: 1800, cacheWrite: 0, output: 100, totalTokens: 2100 }
  f.dispatch(0)
  for (let i = 0; i < 15; i++)
    successfulBatch(f, 'doc-' + i, 'read')[0].usage = usage
  f.finish()
  controlReceipt(f, 'complete')
  f.dispatch(1)
  const write = successfulBatch(f, 'other-role', 'edit')
  write[0].usage = usage
  write[1].content[0].text = 'x'.repeat(4400)
  const read = successfulBatch(f, 'shared', 'read')
  read[0].usage = usage
  f.dispatch(2)
  const original = structuredClone(f.state.workflowState)
  const first = f.project()
  assert.ok(!first.includes(write[1]))
  assert.ok(first.includes(read[1]))
  assert.deepEqual(f.state.workflowState, original)
  // The next task cannot be counted across a role boundary.
  f.state.workflowState.tasks[3].role = 'developer-test'
  f.harness.branch.splice(0, f.harness.branch.length, ...structuredClone(f.harness.branch))
  assert.equal(f.project(), f.history)
  f.state.workflowState.tasks[3].role = 'docs-commit'
  f.harness.branch.splice(0, f.harness.branch.length, ...structuredClone(f.harness.branch))
  assert.deepEqual(f.project(), first)
  const work = successfulBatch(f, 'current', 'write')
  work[0].usage = usage
  const next = f.dispatch(3)
  assert.deepEqual(f.project(), [...first, ...work, next])
  f.harness.branch.splice(0, f.harness.branch.length, ...structuredClone(f.harness.branch))
  assert.deepEqual(f.project(), [...first, ...work, next])
})

test('same-model role changes without reliable pricing isolate writes, restore returning role history and append within each task', () => {
  const f = roleSequence(['developer-test', 'docs-commit', 'developer-test'])
  f.dispatch(0)
  f.state.activeRole.thinkingLevel = 'high'
  const implementation = successfulBatch(f, 'implementation', 'edit', 'bash')
  implementation[0].providerThinkingLevel = 'high'
  const reads = successfulBatch(f, 'verified', 'read', 'grep')
  let developerHistory
  for (const [index, level, tool] of [[1, 'low', 'write'], [2, 'high', 'read']]) {
    f.finish()
    const completed = controlReceipt(f, 'complete')
    if (index === 1)
      developerHistory = [...f.history]
    const dispatch = f.dispatch(index)
    f.state.activeRole.thinkingLevel = level
    const workflow = structuredClone(f.state.workflowState)
    const visible = f.project()
    if (index === 1)
      assert.deepEqual(visible, [f.history[0], ...reads, dispatch])
    else
      assert.deepEqual(visible, [...developerHistory, dispatch])
    assert.ok(!visible.includes(completed))
    assert.ok(hasCompleteToolPairs(visible))
    assert.deepEqual(visible.at(-1).details, workflowHandoffIdentity(workflow))
    assert.deepEqual(f.state.workflowState, workflow)
    const current = successfulBatch(f, 'current-' + index, tool)
    current[0].providerThinkingLevel = level
    assert.deepEqual(f.project(), [...visible, ...current])
  }
})

test('after compaction share only visible reads from a different role without reinstating earlier work', () => {
  const f = roleSequence(['developer-test', 'docs-commit', 'developer-test'])
  f.dispatch(0)
  successfulBatch(f, 'compacted', 'edit')
  const docs = f.dispatch(1)
  successfulBatch(f, 'visible', 'write')
  const reads = successfulBatch(f, 'docs-check', 'read')
  const summary = { role: 'compactionSummary', summary: 'Implemented', tokensBefore: 1000, timestamp: 14 }
  f.history.splice(0, f.history.indexOf(docs), summary)
  const last = f.dispatch(2)
  assert.deepEqual(f.project(), [summary, ...reads, last])
})

test('compacting away a failed attempt does not turn a retry into an uninterrupted role change', () => {
  const f = roleSequence(['developer-test', 'docs-commit'])
  f.dispatch(0)
  f.state.workflowState = blockWorkflowTask(f.state.workflowState, { taskId: 'task-0', reason: 'Review changes' }, 8)
  f.state.workflowState = retryWorkflowTask(f.state.workflowState, 'task-0', 9)
  const retry = f.dispatch(0)
  const summary = { role: 'compactionSummary', summary: 'Review changes', tokensBefore: 1000, timestamp: 10 }
  f.history.splice(0, f.history.indexOf(retry), summary)
  successfulBatch(f, 'edit-after-retry', 'edit')
  const reads = successfulBatch(f, 'verified', 'read')
  const docs = f.dispatch(1)
  assert.deepEqual(f.project(), [summary, ...reads, docs])
})

test('same-model continuity requires a verified prior task and a matching active role even when the final receipt matches', () => {
  const f = roleSequence(['developer-test', 'docs-commit'])
  f.dispatch(0)
  const [owner] = successfulBatch(f, 'implementation', 'edit')
  f.finish()
  controlReceipt(f, 'complete')
  const docs = f.dispatch(1)
  for (const subject of [owner, f.state.activeRole]) {
    for (const [field, value] of [['provider', 'other'], ['provider', undefined], ['model', 'other'], ['model', undefined]]) {
      const original = subject[field]
      subject[field] = value
      assert.deepEqual(f.project(), [f.history[0], docs], `${subject.role} ${field}=${value}`)
      subject[field] = original
    }
  }
})

test('a role change shares only whole read-only groups from the final completed attempt on the same model', () => {
  const f = roleSequence(['developer-test', 'docs-commit'])
  f.dispatch(0)
  successfulBatch(f, 'obsolete', 'read')
  f.state.workflowState = blockWorkflowTask(f.state.workflowState, { taskId: 'task-0', reason: 'Retry' }, 8)
  f.state.workflowState = retryWorkflowTask(f.state.workflowState, 'task-0', 9)
  f.dispatch(0)
  const reads = successfulBatch(f, 'safe', 'read', 'grep')
  successfulBatch(f, 'mixed', 'read', 'write')
  successfulBatch(f, 'other-model', 'read')[0].model = 'other-model'
  successfulBatch(f, 'other-provider', 'read')[0].provider = 'other-provider'
  successfulBatch(f, 'mismatch', 'read')[1].toolName = 'write'
  successfulBatch(f, 'incomplete', 'architect_codemode')[1].nestedCalls = { complete: false, calls: [{ name: 'read', status: 'ok' }] }
  successfulBatch(f, 'script', 'architect_codemode')[1].nestedCalls = { complete: true, calls: [{ name: 'write', status: 'ok' }] }
  const docs = f.dispatch(1)
  assert.deepEqual(f.project(), [f.history[0], ...reads, docs])
  assert.ok(hasCompleteToolPairs(f.project()))
})

test('same-role tasks append to the complete prior view including old and large file reads', () => {
  const { history, project, dispatch, read } = roleSequence(['developer-test', 'developer-test', 'developer-test'])
  dispatch(0)
  read('large', 'x'.repeat(40000))
  for (let i = 0; i < 10; i++) read('read-' + i, 'Part ' + i)
  const first = [...project()]
  const second = dispatch(1)
  assert.ok(project().some(message => message.toolCallId === 'large'))
  assert.deepEqual(project(), [...first, second])
  read('next', 'Another file')
  dispatch(2)
  assert.deepEqual(project(), history)
})

test('returning to a role restores its own history and shared constraints and failures in order', () => {
  const { history, project, dispatch, read } = roleSequence(['developer-test', 'docs-commit', 'developer-test'])
  dispatch(0)
  read('dev', 'Developer investigation')
  const first = [...project()]
  const docs = dispatch(1)
  read('docs', 'Private docs investigation')
  history.push({ role: 'custom', customType: 'pi-init-task-memory-view', content: 'Docs checkpoint', timestamp: 14 })
  history.push({ ...docs, customType: 'pi-init-workflow-continuation' })
  const constraint = { role: 'user', content: 'No changes to generated files', timestamp: 15 }
  history.push(constraint)
  const failed = read('failed', 'Missing file', true)
  assert.deepEqual(project(), [history[0], docs, ...history.slice(history.indexOf(docs) + 1)])
  const last = dispatch(2)
  const original = structuredClone(history)
  assert.deepEqual(project(), [...first, constraint, ...failed, last])
  assert.ok(hasCompleteToolPairs(project()))
  assert.deepEqual(history, original)
})

test('retry keeps the previous attempt isolated even after the task completes', () => {
  const { state, history, dispatch, project, read } = roleSequence(['developer-test', 'developer-test'])
  dispatch(0)
  read('obsolete', 'Old file')
  const failure = read('failed', 'Failed read', true)
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'task-0', reason: 'Check source' }, 8)
  state.workflowState = retryWorkflowTask(state.workflowState, 'task-0', 9)
  const retry = dispatch(0)
  const current = read('fresh', 'Updated file')
  const expected = [history[0], ...failure, retry, ...current]
  assert.deepEqual(project(), expected)
  const next = dispatch(1)
  assert.deepEqual(project(), [...expected, next])
})

test('replanning and execution each recover their own earlier observations across plan versions', () => {
  const { state, harness, history, dispatch, finish, project, read } = roleSequence(['developer-test', 'developer-test', 'developer-test'])
  function replan() {
    state.workflowState = requestWorkflowReplan(state.workflowState, { direction: 'Review remaining work' })
    finish()
    state.workflowState = ensureWorkflowReplanHandoff(state.workflowState)
    state.workflowState.continuation.phase = 'queued'
    state.activeRole = { role: 'architect', provider, model }
    const details = workflowReplanIdentity(state.workflowState)
    const message = { role: 'custom', customType: 'pi-init-workflow-replan', content: 'Review', details, timestamp: history.length }
    harness.branch.push({ ...message, type: 'custom_message' })
    history.push(message)
    return message
  }
  read('planning', 'Shared initial investigation')
  dispatch(0)
  read('dev', 'Developer file')
  const dev = [...project()]
  const review = replan()
  const architect = [...project()]
  assert.equal(architect.at(-1), review)
  assert.ok(architect.some(message => message.toolCallId === 'planning'))
  assert.ok(!architect.some(message => message.toolCallId === 'dev'))
  const investigation = read('architect', 'Architect file')
  const confirmed = successfulBatch({ harness, history }, 'confirmed', 'read')
  state.workflowState = applyWorkflowReplan(state.workflowState, {
    revisionId: review.details.revisionId,
    summary: 'Revised',
    tasks: [],
    retainTaskIds: ['task-1', 'task-2'],
  })
  const next = dispatch(1)
  assert.deepEqual(project(), [...dev, ...confirmed, next])
  read('dev-2', 'Another developer file')
  const secondReview = replan()
  assert.deepEqual(project(), [...architect, ...investigation, ...confirmed, secondReview])
})

test('identical role and task names cannot import a previous workflow or restore compacted history', () => {
  const previous = roleSequence(['developer-test'])
  previous.dispatch(0)
  previous.read('previous', 'Unrelated file')
  const { harness, history, project, dispatch, read } = roleSequence(['developer-test', 'developer-test', 'developer-test'])
  const constraints = [previous.history[0], history[0]]
  history.unshift(...previous.history)
  harness.branch.push(...previous.harness.branch)
  const first = dispatch(0)
  const initial = read('initial', 'Current workflow')
  const next = dispatch(1)
  assert.deepEqual(project(), [...constraints, first, ...initial, next])
  const summary = { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 1000, timestamp: 10 }
  history.splice(0, history.indexOf(next), summary)
  const visible = read('visible', 'After compaction')
  const last = dispatch(2)
  assert.deepEqual(project(), [summary, next, ...visible, last])
})

test('a missing intervening role boundary or a split tool group prevents role attribution', () => {
  const { history, dispatch, project, read } = roleSequence(['developer-test', 'docs-commit', 'developer-test'])
  dispatch(0)
  const [, result] = read('file', 'source')
  const middle = dispatch(1)
  read('docs', 'notes')
  dispatch(2)
  history.splice(history.indexOf(result), 2, middle, result)
  assert.equal(project().at(-1).details.code, 'ROLE_CONTEXT_VIEW_REUSE_PAIR_UNSAFE')
  history.splice(history.indexOf(middle), 1)
  assert.deepEqual(project().slice(0, -1), history)
  assert.equal(project().at(-1).details.code, 'ROLE_CONTEXT_VIEW_PREVIOUS_BOUNDARY_UNAVAILABLE')
})

test('after native compaction the workflow preserves the summary and extends the previous request', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const summary = { role: 'compactionSummary', summary: 'Preserve caller errors', tokensBefore: 403804, timestamp: 1 }
  const messages = [
    summary,
    { role: 'assistant', content: [{ type: 'toolCall', id: 'old', name: 'read', arguments: {} }], timestamp: 2 },
    { role: 'toolResult', toolName: 'read', toolCallId: 'old', content: [], isError: false, timestamp: 3 },
    handoffMessage,
  ]
  const project = history => callContextHandler(state, harness, history)?.messages ?? history
  const first = project(messages)
  assert.deepEqual(first, [summary, handoffMessage])
  assert.equal(first[0], summary)
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'live', name: 'read', arguments: {} }], timestamp: 15 }
  const result = { role: 'toolResult', toolName: 'read', toolCallId: 'live', content: [], isError: false, timestamp: 16 }
  assert.deepEqual(project([...messages, call, result]), [...first, call, result])
  for (const broken of [[result], [call], [call, result, { ...result }]]) {
    const history = [summary, ...broken, handoffMessage]
    const fallback = project(history)
    assert.deepEqual(fallback.slice(0, -1), history)
    assert.equal(fallback.at(-1).details.code, 'ROLE_CONTEXT_VIEW_REUSE_PAIR_UNSAFE')
  }
})

test('public context callback isolates the current role window while retaining new instructions, failures, and tool pairs', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const previousIdentity = {
    workflowId: 'previous-workflow',
    planVersion: 0,
    sessionId,
    recoveryGeneration: 0,
    revisionId: 'previous-revision',
    handoffId: 'previous-handoff',
  }
  const previousMarker = {
    role: 'custom',
    customType: 'pi-init-workflow-replan',
    content: 'previous handoff',
    details: previousIdentity,
    timestamp: 1,
  }
  harness.branch.unshift({ type: 'custom_message', customType: previousMarker.customType, details: previousIdentity })
  const messages = [
    { role: 'user', content: 'old unrelated request', timestamp: 0 },
    { role: 'assistant', content: [{ type: 'text', text: 'obsolete successful discussion'.repeat(1000) }], timestamp: 0 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'ancient-error', name: 'read', arguments: {} }], timestamp: 0 },
    { role: 'toolResult', toolCallId: 'ancient-error', toolName: 'read', content: [{ type: 'text', text: 'unresolved failure' }], isError: true, timestamp: 0 },
    { role: 'custom', customType: 'unknown-outcome', content: 'Do not replay pending write', timestamp: 0 },
    previousMarker,
    { role: 'user', content: 'new instruction before handoff: preserve the caller error', timestamp: 2 },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'previous-failed-call', name: 'read', arguments: { path: 'src/old.ts' } }],
      stopReason: 'toolUse',
      timestamp: 3,
    },
    { role: 'toolResult', toolCallId: 'previous-failed-call', toolName: 'read', content: [{ type: 'text', text: 'previous failure' }], isError: true, timestamp: 4 },
    handoffMessage,
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'current-call', name: 'read', arguments: { path: 'src/input.ts' } }],
      stopReason: 'toolUse',
      timestamp: 15,
    },
    { role: 'toolResult', toolCallId: 'current-call', toolName: 'read', content: [{ type: 'text', text: 'large current output' }], isError: true, timestamp: 16 },
    { role: 'assistant', content: [{ type: 'text', text: 'Provider returned a real error.' }], stopReason: 'error', errorMessage: 'provider failure', timestamp: 17 },
    { role: 'user', content: 'new instruction during current execution', timestamp: 18 },
  ]
  const originalMessages = structuredClone(messages)
  const originalBranch = structuredClone(harness.branch)
  const handlers = new Map()
  const pi = { on(name, handler) {
    handlers.set(name, handler)
  } }
  createRoleContextPipeline(pi, state, { contextView: createRoleContextView(state).context })
  const result = handlers.get('context_with_system')({ type: 'context_with_system', messages }, harness.context)

  assert.ok(result)
  assert.equal(result.messages.some(message => message.content === 'old unrelated request'), true, 'without a semantic checkpoint an older user request may still contain active constraints')
  assert.ok(result.messages.some(message => message.toolCallId === 'ancient-error'))
  assert.ok(result.messages.some(message => message.customType === 'unknown-outcome'))
  assert.ok(hasCompleteToolPairs(result.messages))
  assert.ok(JSON.stringify(result.messages).length < JSON.stringify(messages).length)
  assert.ok(result.messages.some(message => message.content === 'new instruction before handoff: preserve the caller error'))
  assert.ok(result.messages.some(message => message.content === 'new instruction during current execution'))
  assert.ok(result.messages.some(message => message.role === 'assistant' && message.content.some(part => part.type === 'toolCall' && part.id === 'previous-failed-call')))
  assert.equal(result.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'previous-failed-call')?.content[0]?.text, 'previous failure')
  assert.ok(result.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'previous-failed-call' && message.isError))
  assert.equal(result.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'current-call')?.content[0]?.text, 'large current output')
  assert.ok(result.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'current-call' && message.isError))
  assert.ok(result.messages.some(message => message.role === 'assistant' && message.errorMessage === 'provider failure'))
  assert.deepEqual(result.messages.find(message => message.role === 'assistant'
    && message.content.some(part => part.type === 'toolCall' && part.id === 'current-call'))?.content[0], { type: 'toolCall', id: 'current-call', name: 'read', arguments: { path: 'src/input.ts' } })
  assert.deepEqual(messages, originalMessages, 'the context hook must not mutate Pi\'s input array or session messages')
  assert.deepEqual(harness.branch, originalBranch, 'context filtering must not rewrite branch entries')
  assert.equal(result.messages.some(message => message.role === 'system'), false, 'a conversation-only input must not invent host system messages')
})

test('unknown boundaries and damaged pairs fail open while host system messages remain untouched', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const ordinaryPrefix = [{ role: 'user', content: 'keep all input', timestamp: 1 }]
  const absentAnchor = callContextHandler(state, harness, ordinaryPrefix)
  assert.deepEqual(absentAnchor.messages.slice(0, ordinaryPrefix.length), ordinaryPrefix)
  const notice = absentAnchor.messages.at(-1)
  assert.equal(notice.customType, ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE)
  assert.equal(notice.details.code, 'ROLE_CONTEXT_VIEW_MESSAGE_BOUNDARY_UNAVAILABLE')
  assert.match(notice.content, /不改变执行权限.*不要仅因.*block/s)
  assert.equal(state.workflowState.status, 'running')

  const danglingTool = [handoffMessage, {
    role: 'toolResult',
    toolCallId: 'missing-call',
    toolName: 'read',
    content: [],
    isError: false,
    timestamp: 1,
  }]
  const damagedPair = callContextHandler(state, harness, danglingTool)
  assert.deepEqual(damagedPair.messages.slice(0, danglingTool.length), danglingTool)
  assert.equal(damagedPair.messages.at(-1).details.code, 'ROLE_CONTEXT_VIEW_TOOL_PAIR_UNSAFE')

  const systemInput = [{ role: 'system', content: 'Pi-managed prompt', timestamp: 0 }, handoffMessage]
  const systemResult = callContextHandler(state, harness, systemInput)
  assert.equal(systemResult, undefined, 'the public hook separates host system messages from the unchanged conversation')
  const unexpectedSystem = createRoleContextView(state).context({ type: 'context', messages: systemInput }, harness.context)
  assert.deepEqual(unexpectedSystem.messages.slice(0, systemInput.length), systemInput)
  assert.equal(unexpectedSystem.messages.at(-1).details.code, 'ROLE_CONTEXT_VIEW_SYSTEM_MESSAGE_PRESENT')

  const mismatchedSessionState = structuredClone(state)
  mismatchedSessionState.workflowState.sessionId = 'other-session'
  const mismatchMessages = [{ role: 'user', content: 'keep the full forked history', timestamp: 1 }, handoffMessage]
  const mismatchResult = callContextHandler(mismatchedSessionState, harness, mismatchMessages)
  assert.deepEqual(mismatchResult.messages.slice(0, mismatchMessages.length), mismatchMessages)
  assert.equal(mismatchResult.messages.at(-1).details.code, 'ROLE_CONTEXT_VIEW_SESSION_MISMATCH')
})

test('ordinary conversations and role-recovery requests keep their existing full context behavior', () => {
  const state = createExtensionRuntimeState()
  const harness = createExtensionHarness([], { sessionId })
  const messages = [{ role: 'user', content: 'ordinary microtask', timestamp: 1 }]
  assert.equal(createRoleContextView(state).context({ type: 'context', messages }, harness.context), undefined)

  const { state: activeState, handoffMessage } = makeWorkflowContextFixture()
  activeState.roleRecoveryPending = true
  assert.equal(createRoleContextView(activeState).context({ type: 'context', messages: [handoffMessage] }, harness.context), undefined)
})

test('task handoff packages retain only direct dependency results', () => {
  const { state } = makeWorkflowContextFixture()
  const dependency = state.workflowState.tasks.find(item => item.id === 'dependency')
  dependency.delivery = {
    changes: [{ path: 'src/contract.ts', sourceId: 'not-shared' }],
    receipts: [{ summary: 'build 782', evidenceId: 'check-782' }],
    followUps: ['核对结算周期'],
  }
  dependency.verificationEvidenceIds = ['check-782']
  dependency.verification = [{ check: 'tests', status: 'passed', details: 'long output '.repeat(3000) + 'final marker' }, { check: 'staging', status: 'not-run', details: '未获授权' }]
  state.workflowState.tasks.find(item => item.id === 'unrelated-a').delivery = { followUps: ['unrelated note'] }
  const messages = createWorkflowMessages(state, {
    pi: { sendMessage() {} },
    setInternalContinuationPending() {},
    persistWorkflowState(next) {
      return next
    },
  })
  const prompt = messages.workflowTaskPrompt('current')
  assert.match(prompt, /Apply the confirmed input contract/)
  assert.match(prompt, /dependency completed result/)
  assert.match(prompt, /src\/contract.ts/)
  assert.match(prompt, /build 782.*check-782/)
  assert.match(prompt, /未执行.*staging.*未获授权/)
  assert.match(prompt, /待处理.*核对结算周期/)
  assert.doesNotMatch(prompt, /not-shared|unrelated note/)
  assert.ok(prompt.length < 4000)
  assert.doesNotMatch(prompt, /final marker/)
  const full = formatWorkflowStatusText(createWorkflowStatusView(state.workflowState, { workflowDispatchInFlight: false }))
  assert.match(full, /final marker/)
  assert.doesNotMatch(prompt, /Unrelated completed work A/)
  assert.doesNotMatch(prompt, /Unrelated completed work B/)

  let replanState = requestWorkflowReplan(state.workflowState, { direction: 'continue only with traceable evidence' }, 14)
  replanState = completeWorkflowTask(replanState, {
    taskId: 'current',
    completionSummary: 'current completed result',
    implementationRationale: 'finished before applying the new direction',
    verification: [{ check: 'fixture check', status: 'passed', details: 'node --test test/current.test.js → passed' }],
  }, 15)
  replanState = ensureWorkflowReplanHandoff(replanState)
  state.workflowState = replanState
  const replanPrompt = messages.workflowReplanPrompt(workflowReplanIdentity(replanState))
  assert.match(replanPrompt, /current completed result/)
  assert.match(replanPrompt, /unrelated-a:follow-up:1/)
  assert.doesNotMatch(replanPrompt, /unrelated note/)
  assert.doesNotMatch(replanPrompt, /Unrelated completed work A/)
  assert.doesNotMatch(replanPrompt, /Unrelated completed work B/)
})
test('retired evidence actions are absent while task memory remains available', () => {
  const tool = createExtensionHarness().tools.find(tool => tool.name === 'task_workflow')
  const schema = JSON.stringify(tool.parameters.properties.action)
  for (const action of ['request-evidence', 'report-evidence', 'review-evidence', 'clarify', 'review-child']) assert.equal(schema.includes(action), false)
  assert.ok(tool.parameters.properties.checkpoint)
  assert.equal(tool.parameters.properties.coordinationIdentity, undefined)
})
test('first verified handoff retains successful investigation and validation as complete pairs', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const call = { role: 'assistant', content: [
    { type: 'toolCall', id: 'read-success', name: 'read', arguments: { path: 'src/input.ts' } },
    { type: 'toolCall', id: 'test-success', name: 'bash', arguments: { command: 'node --test' } },
  ], timestamp: 2 }
  const results = [
    { role: 'toolResult', toolCallId: 'read-success', toolName: 'read', content: [{ type: 'text', text: 'verified source' }], isError: false, timestamp: 3 },
    { role: 'toolResult', toolCallId: 'test-success', toolName: 'bash', content: [{ type: 'text', text: 'tests passed' }], isError: false, timestamp: 4 },
  ]
  const messages = [{ role: 'user', content: 'current goal', timestamp: 1 }, call, ...results, handoffMessage]
  const result = callContextHandler(state, harness, messages)
  for (const message of [call, ...results]) assert.ok(result.messages.includes(message))
  assert.equal(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), false)
})

test('the active handoff protects structured failures and uncertain side effects beyond the observation budget', () => {
  for (const metadata of [
    { details: { exitCode: 7 } },
    { details: { outcomeUnknown: true } },
    { nestedCalls: { complete: true, calls: [{ status: 'error' }] } },
    { nestedCalls: { complete: true, calls: [{ status: 'ok', outcomeUnknown: true }] } },
  ]) {
    const { state, harness, handoffMessage } = makeWorkflowContextFixture()
    const group = [
      { role: 'assistant', content: ['parallel', 'batch'].map(id => ({ type: 'toolCall', name: 'codemode', id, arguments: {} })) },
      { role: 'toolResult', toolCallId: 'parallel', toolName: 'codemode', content: [], isError: false },
      { role: 'toolResult', toolCallId: 'batch', toolName: 'codemode', content: [{ type: 'text', text: 'x'.repeat(40000) }], isError: false, ...metadata },
    ]
    const input = [{ role: 'user', content: 'goal' }, ...group, handoffMessage]
    const projected = callContextHandler(state, harness, input)?.messages ?? input
    assert.deepEqual(projected.filter(message => message.role === 'toolResult').map(item => item.toolCallId), ['parallel', 'batch'])
    assert.ok(hasCompleteToolPairs(projected))
  }
})

test('reuse keeps newest complete groups within count/size budgets and excludes old routing identities', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const messages = [{ role: 'user', content: 'current goal', timestamp: 1 }]
  for (let index = 0; index < 11; index++) {
    const id = 'read-' + index
    messages.push({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'source.ts' } }], timestamp: 2 })
    messages.push({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: index === 10 ? 'x'.repeat(40000) : 'source' }], isError: false, timestamp: 3 })
  }
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'old-status', name: 'task_workflow', arguments: { action: 'status' } }], timestamp: 4 })
  messages.push({ role: 'toolResult', toolCallId: 'old-status', toolName: 'task_workflow', content: [{ type: 'text', text: 'old identity' }], isError: false, timestamp: 5 })
  messages.push(handoffMessage)
  const trace = []
  state.traceHandoff = (_ctx, event, data) => trace.push({ event, data })
  const result = callContextHandler(state, harness, messages)
  const kept = result.messages.filter(message => message.role === 'toolResult')
  assert.deepEqual(kept.map(message => message.toolCallId), Array.from({ length: 8 }, (_, i) => 'read-' + (i + 2)))
  assert.equal(trace[0].data.retainedGroups, 8)
  assert.equal(trace[0].data.omittedGroups, 3)
  assert.ok(result.messages.some(message => message.customType === 'pi-init-prior-tool-observations'))
})

test('reuse does not cross prior branch boundary and never crops a partially paired parallel group', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'read', arguments: {} }, { type: 'toolCall', id: 'b', name: 'read', arguments: {} }], timestamp: 1 }
  const partial = { role: 'toolResult', toolCallId: 'a', toolName: 'read', content: [], isError: false, timestamp: 2 }
  const result = callContextHandler(state, harness, [{ role: 'user', content: 'goal', timestamp: 0 }, call, partial, handoffMessage])
  assert.ok(result.messages.includes(call))
  assert.ok(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
  const foreign = { role: 'custom', customType: 'pi-init-workflow-task', details: { sessionId: 'foreign' }, content: 'foreign', timestamp: 0 }
  const mismatch = callContextHandler(state, harness, [foreign, call, partial, handoffMessage])
  assert.ok(mismatch.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
})

function pausedStatusObservation() {
  return [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'paused-status', name: 'task_workflow', arguments: { action: 'status' } }], timestamp: 30 },
    { role: 'toolResult', toolCallId: 'paused-status', toolName: 'task_workflow', content: [{ type: 'text', text: 'current persisted paused status' }], isError: false, timestamp: 31 },
  ]
}

test('paused status survives missing ancient handoffs and repeated projections', () => {
  const { state, harness, handoffMessage, identity } = makeWorkflowContextFixture()
  harness.branch.unshift({ type: 'custom_message', customType: 'pi-init-workflow-task', details: { ...identity, taskId: 'dependency', attemptId: 'older-attempt', handoffId: 'older-handoff' } })
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
  harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const observations = pausedStatusObservation()
  let messages = [{ role: 'user', content: 'Original goal', timestamp: 1 }, handoffMessage, ...observations]
  for (let projection = 0; projection < 3; projection++) {
    messages = createRoleContextView(state).context({ type: 'context', messages }, harness.context).messages
    for (const observation of observations) assert.ok(messages.includes(observation), `projection ${projection} retains status`)
    assert.equal(messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), false)
    assert.equal(messages.some(message => message.customType === 'pi-init-workflow-task'), false)
    assert.equal(messages.filter(message => message.customType === 'pi-init-workflow-paused-context').length, 1)
    assert.equal(messages.at(-1).details.attemptId, undefined)
  }
})

test('architecture-review projects complete status and native read observations from the current question', () => {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ summary: 'Review before execution', sessionId, reviewRequired: true, tasks: [{ id: 'first', task: 'First task', files: ['src/input.ts'], acceptanceCriteria: ['Reviewed'] }] }, 10)
  const harness = createExtensionHarness([], { sessionId })
  harness.branch.push({ type: 'custom', id: 'initial-review', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const observations = pausedStatusObservation()
  const previousRead = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'previous-read', name: 'read', arguments: { path: 'old.ts' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'previous-read', toolName: 'read', content: [], timestamp: 3 },
  ]
  const currentReads = [
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'current-read', name: 'read', arguments: { path: 'src/input.ts' } },
      { type: 'toolCall', id: 'current-grep', name: 'grep', arguments: { pattern: 'contract' } },
    ], timestamp: 32 },
    { role: 'toolResult', toolCallId: 'current-grep', toolName: 'grep', content: [], timestamp: 33 },
    { role: 'toolResult', toolCallId: 'current-read', toolName: 'read', content: [{ type: 'text', text: 'Current contract' }], timestamp: 34 },
  ]
  const mixed = [
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'mixed-read', name: 'read', arguments: { path: 'src/input.ts' } },
      { type: 'toolCall', id: 'mixed-edit', name: 'edit', arguments: { path: 'src/input.ts' } },
    ], timestamp: 35 },
    { role: 'toolResult', toolCallId: 'mixed-read', toolName: 'read', content: [], timestamp: 36 },
    { role: 'toolResult', toolCallId: 'mixed-edit', toolName: 'edit', content: [], isError: true, timestamp: 37 },
  ]
  const question = { role: 'user', content: 'Where is the input contract?', timestamp: 29 }
  const messages = [{ role: 'user', content: 'Review goal', timestamp: 1 }, ...previousRead, question, ...observations, ...currentReads, ...mixed]
  const projection = callContextHandler(state, harness, messages).messages
  for (const observation of [...observations, ...currentReads]) assert.ok(projection.includes(observation))
  for (const excluded of [...previousRead, ...mixed]) assert.ok(!projection.includes(excluded))
  assert.deepEqual(callContextHandler(state, harness, projection).messages, projection)
  assert.ok(hasCompleteToolPairs(projection))
  assert.equal(state.workflowState.status, 'paused')
  assert.equal(state.workflowState.currentTaskId, undefined)

  for (const results of [[currentReads[1]], [currentReads[1], { ...currentReads[2], toolName: 'edit' }]]) {
    const malformed = callContextHandler(state, harness, [question, currentReads[0], ...results]).messages
    assert.ok(malformed.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
    assert.ok(!malformed.some(message => message.role === 'assistant' || message.role === 'toolResult'))
  }
})

test('architecture-review keeps the latest read whole when the byte budget is exhausted', () => {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ summary: 'Review before execution', sessionId, reviewRequired: true, tasks: [{ id: 'first', task: 'First task', files: ['src/input.ts'], acceptanceCriteria: ['Reviewed'] }] }, 10)
  const harness = createExtensionHarness([], { sessionId })
  harness.context.model = { contextWindow: 5000 }
  harness.branch.push({ type: 'custom', id: 'initial-review', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const read = { role: 'assistant', content: [{ type: 'toolCall', id: 'current-read', name: 'read', arguments: { path: 'src/input.ts' } }], timestamp: 30 }
  const result = { role: 'toolResult', toolCallId: 'current-read', toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(9000) }], timestamp: 31 }
  const { messages } = callContextHandler(state, harness, [{ role: 'user', content: 'What does src/input.ts contain?', timestamp: 29 }, read, result])
  assert.ok(messages.includes(read))
  assert.ok(messages.includes(result))
  assert.ok(hasCompleteToolPairs(messages))
})

test('markerless paused status remains fail closed for corrupt snapshots and incomplete or mutating groups', () => {
  for (const failure of ['foreign-snapshot', 'malformed-snapshot', 'missing-result', 'mixed-execution', 'foreign-marker']) {
    const { state, harness } = makeWorkflowContextFixture()
    state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
    const snapshot = structuredClone(state.workflowState)
    if (failure === 'foreign-snapshot')
      snapshot.sessionId = 'foreign'
    if (failure === 'malformed-snapshot')
      snapshot.tasks = null
    harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: snapshot })
    const observations = pausedStatusObservation()
    if (failure === 'missing-result')
      observations.pop()
    if (failure === 'mixed-execution') {
      observations[0].content.push({ type: 'toolCall', id: 'old-start', name: 'task_workflow', arguments: { action: 'start', taskId: 'current' } })
      observations.push({ role: 'toolResult', toolCallId: 'old-start', toolName: 'task_workflow', content: [], timestamp: 32 })
    }
    const messages = [{ role: 'user', content: 'Recover safely', timestamp: 1 }, ...observations]
    if (failure === 'foreign-marker')
      messages.unshift({ role: 'custom', customType: 'pi-init-workflow-task', details: { sessionId: 'foreign' }, content: 'foreign', timestamp: 0 })
    const result = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
    assert.equal(result.messages.some(message => message.role === 'toolResult'), false, failure)
    assert.equal(result.messages.some(message => message.role === 'assistant'), false, failure)
    if (failure !== 'mixed-execution')
      assert.ok(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), failure)
    assert.equal(state.workflowState.status, 'paused', failure)
  }
})

test('unconfirmed paused snapshots report a completed status observation instead of requesting endless polling', () => {
  const { state, harness } = makeWorkflowContextFixture()
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
  const messages = [{ role: 'user', content: 'Recover safely', timestamp: 1 }, ...pausedStatusObservation()]
  const result = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
  const diagnostic = result.messages.find(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE)
  assert.equal(diagnostic.details.statusObserved, true)
  assert.match(diagnostic.content, /不要反复查询/)
  assert.equal(result.messages.some(message => message.role === 'toolResult'), false)
  assert.equal(state.workflowState.status, 'paused')
})

test('identical historical handoff deliveries do not erase paused observations or grant execution identity', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  harness.branch.push({ type: 'custom_message', id: 'redelivered', customType: handoffMessage.customType, details: structuredClone(handoffMessage.details) })
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
  harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const observations = pausedStatusObservation()
  const messages = [{ role: 'user', content: 'Recover safely', timestamp: 1 }, handoffMessage, { ...handoffMessage, timestamp: 25 }, ...observations]
  const result = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
  for (const observation of observations) assert.ok(result.messages.includes(observation))
  assert.equal(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), false)
  assert.equal(result.messages.at(-1).details.attemptId, undefined)
  assert.equal(state.workflowState.status, 'paused')
  const active = makeWorkflowContextFixture()
  active.harness.branch.push({ type: 'custom_message', customType: active.handoffMessage.customType, details: structuredClone(active.handoffMessage.details) })
  const rejected = createRoleContextView(active.state).context({ type: 'context', messages: [active.handoffMessage] }, active.harness.context)
  assert.ok(rejected.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE))
})

test('unchanged current status remains observed across later non-mutating user reminders', () => {
  const { state, harness } = makeWorkflowContextFixture()
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
  const observations = pausedStatusObservation()
  observations[1].details = structuredClone(state.workflowState)
  const result = createRoleContextView(state).context({ type: 'context', messages: [{ role: 'user', content: 'Recover safely', timestamp: 1 }, ...observations, { role: 'user', content: 'Task list reference only', timestamp: 32 }] }, harness.context)
  const diagnostic = result.messages.find(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE)
  assert.equal(diagnostic.details.statusObserved, true)
})

test('host system messages survive paused projection without being mistaken for broken tool pairs', () => {
  const { state, harness, handoffMessage } = makeWorkflowContextFixture()
  state.workflowState = blockWorkflowTask(state.workflowState, { taskId: 'current', reason: 'Needs confirmation' }, 20)
  harness.branch.push({ type: 'custom', id: 'paused-source', customType: 'pi-init-workflow', data: structuredClone(state.workflowState) })
  const system = { role: 'system', content: 'Host-managed role prompt', sections: { host: 'untouched' }, timestamp: 29 }
  const observations = pausedStatusObservation()
  const summary = { role: 'compactionSummary', summary: 'Prior constraints', tokensBefore: 10000, timestamp: 0 }
  const messages = [summary, { role: 'user', content: 'Recover safely', timestamp: 1 }, handoffMessage, system, ...observations]
  const result = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
  assert.equal(result.messages[0], summary)
  assert.ok(result.messages.includes(system))
  for (const observation of observations) assert.ok(result.messages.includes(observation))
  assert.equal(result.messages.some(message => message.customType === ROLE_CONTEXT_VIEW_DIAGNOSTIC_TYPE), false)
  harness.branch.pop()
  const failed = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
  assert.ok(failed.messages.includes(system))
  assert.ok(!failed.messages.includes(summary))
  assert.equal(state.workflowState.status, 'paused')
})

test('shared tool grouping preserves interleaved parallel results and absolute window indices', () => {
  const call = id => ({ type: 'toolCall', id, name: 'read', arguments: {} })
  const result = (id, isError = false) => ({ role: 'toolResult', toolCallId: id, toolName: 'read', isError, content: [] })
  const messages = [{ role: 'user', content: 'goal' }, { role: 'assistant', content: [call('a'), call('b')] }, result('b', true), { role: 'assistant', content: [call('c')] }, result('a'), result('c')]
  const groups = groupToolMessages(messages)
  assert.deepEqual(groups.map(group => group.indices), [[0], [1, 2, 4], [3, 5]])
  assert.equal(groups[1].failed, true)
  assert.deepEqual(groupToolMessages(messages, 1, messages.length).map(group => group.indices), [[1, 2, 4], [3, 5]])
  assert.equal(groupToolMessages(messages, 1, 3), undefined)
  assert.equal(hasCompleteToolPairs(messages), true)
  for (const broken of [messages.slice(0, -1), [result('orphan')], [{ role: 'assistant', content: [call('a'), call('a')] }, result('a')], [{ role: 'assistant', content: [call('')] }, result('')], [...messages, result('a')], [{ role: 'system', content: 'host' }]]) {
    assert.equal(groupToolMessages(broken), undefined)
    assert.equal(hasCompleteToolPairs(broken), false)
  }
})

test('recovery bootstrap names the next role step instead of requiring a blocked Skill read', () => {
  const state = createExtensionRuntimeState()
  state.roleRecoveryPending = true
  const recovery = createRoleRecovery({ on() {} }, state)
  const result = recovery.guardToolCall({ toolName: 'read', input: { path: 'SKILL.md' } })
  assert.equal(result.code, 'ROLE_RECOVERY_REQUIRED')
  assert.match(result.message, /developer-test/)
  assert.match(result.message, /docs-commit/)
  assert.match(result.message, /不要先读取Skill/)
  assert.equal(recovery.guardToolCall({ toolName: 'switch_role', input: { role: 'developer-test' } }), undefined)
})
