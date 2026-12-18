import assert from 'node:assert/strict'
import test from 'node:test'
import { ExtensionRunner } from '@earendil-works/pi-coding-agent'
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai'
import { completeWorkflowTask, createWorkflowState, setWorkflowHandoffPhase, startWorkflowTask, workflowHandoffIdentity } from '../src/workflow.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createRoleRecovery, ROLE_RECOVERY_MESSAGE_TYPE } from '../extensions/role/role-recovery.ts'
import { createRoleContextPipeline } from '../extensions/role/role-context-pipeline.ts'
import { createRoleContextView } from '../extensions/role/role-context-view.ts'
import { createRuntimeRoutingContext } from '../extensions/role/runtime-routing-context.ts'
import { createWorkflowDelivery } from '../extensions/workflow/workflow-delivery.ts'

function fixture() {
  const handlers = new Map()
  const errors = []
  const state = createExtensionRuntimeState()
  const ctx = {
    model: { provider: 'test', id: 'test', contextWindow: 1000000 },
    sessionManager: { getSessionId: () => 'system-history', getBranch: () => [] },
    ui: { notify() {} },
  }
  state.currentContext = ctx
  const pi = {
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
    },
    appendEntry() {
      assert.fail('request projections must not persist session entries')
    },
    sendMessage() {
      assert.fail('request projections must not dispatch messages')
    },
  }
  const runner = new ExtensionRunner([{ path: 'context-system-preservation', handlers }], {}, process.cwd(), ctx.sessionManager, {})
  runner.createContext = () => ctx
  runner.onError(error => errors.push(error))
  return { state, ctx, pi, runner, errors }
}

const tool = (name, description = name) => ({ name, description, parameters: { type: 'object', properties: {} } })
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 })
function transcript() {
  return [
    { role: 'system', content: 'Stable host instructions', sections: { runtime: 'recovering', stable: 'unchanged', temporary: 'remove later' }, toolsAdded: [tool('read'), tool('write')], timestamp: 0 },
    { role: 'user', content: 'Original goal', timestamp: 1 },
    assistant('obsolete discussion'),
    { role: 'system', content: '', sections: { runtime: 'confirmed', temporary: null }, toolsRemoved: [{ name: 'write' }], toolsAdded: [tool('inspect')], timestamp: 2 },
    { role: 'user', content: 'Current constraint', timestamp: 3 },
    assistant('current observation'),
    { role: 'system', content: '', sections: { role: 'developer-test' }, toolsRemoved: [{ name: 'inspect' }], toolsAdded: [tool('read', 'updated declaration')], timestamp: 4 },
    { role: 'user', content: 'Continue', timestamp: 5 },
  ]
}

function assertSystemHistory(before, after) {
  assert.deepEqual(after[0], before[0], 'the initial instructions and declarations must remain the cached leading prefix')
  assert.deepEqual(after.filter(message => message.role === 'system'), before.filter(message => message.role === 'system'), 'system deltas must retain their content, order, additions, removals and section deletions')
  assert.deepEqual(getCurrentSystemMessage(after), getCurrentSystemMessage(before), 'the effective prompt and tool state must be unchanged')
  assert.deepEqual(getCurrentTools(after), [tool('read', 'updated declaration')])
  assert.equal(getCurrentSystemMessage(after).sections.temporary, undefined)
}

test('SDK recovery annotation preserves the existing system-history prefix', async () => {
  const f = fixture()
  f.state.roleRecoveryPending = true
  createRoleContextPipeline(f.pi, f.state)
  const messages = transcript()
  messages.push({ role: 'system', content: '', sections: { latest: 'keep before the recovery notice' }, timestamp: 6 })
  const before = structuredClone(messages)
  const output = await f.runner.emitContext(messages)
  assertSystemHistory(before, output)
  assert.deepEqual(output.slice(0, -1), before)
  assert.equal(output.at(-1).customType, ROLE_RECOVERY_MESSAGE_TYPE)
  assert.deepEqual(messages, before, 'the persisted source transcript must not be rewritten')
  assert.deepEqual(f.errors, [])
})

test('missing session identity keeps the real recovery gate without synthesizing confirmation', async () => {
  const f = fixture()
  f.ctx.sessionManager.getSessionId = () => {
    throw new Error('Session identity unavailable')
  }
  f.state.roleRecoveryPending = true
  createRoleContextPipeline(f.pi, f.state)
  const messages = transcript()
  const pending = await f.runner.emitContext(messages)
  assert.equal(pending.at(-1).customType, ROLE_RECOVERY_MESSAGE_TYPE)
  f.state.roleRecoveryPending = false
  f.state.activeRole = { role: 'architect' }
  assert.deepEqual(await f.runner.emitContext(messages), messages)
  assert.deepEqual(f.errors, [])
})

test('SDK ordered conversation projection preserves system-delta boundaries around surviving messages', async () => {
  const f = fixture()
  const summary = { role: 'custom', customType: 'test-summary', content: 'Prior observations', timestamp: 0 }
  createRoleContextPipeline(f.pi, f.state, {
    contextView: event => ({ messages: [summary, ...event.messages.filter(message =>
      !(message.role === 'assistant' && message.content[0].text === 'obsolete discussion'))] }),
  })
  const messages = transcript()
  const before = structuredClone(messages)
  const output = await f.runner.emitContext(messages)
  assertSystemHistory(before, output)
  assert.deepEqual(output, [before[0], summary, before[1], ...before.slice(3)])
  assert.deepEqual(messages, before)
  assert.deepEqual(f.errors, [])
})

test('SDK ordinary no-op context retains every system and conversation message', async () => {
  const f = fixture()
  createRoleContextPipeline(f.pi, f.state)
  const messages = transcript()
  const before = structuredClone(messages)
  const output = await f.runner.emitContext(messages)
  assert.deepEqual(output, before)
  assertSystemHistory(before, output)
  assert.deepEqual(messages, before)
  assert.deepEqual(f.errors, [])
})

test('SDK completion-report projection preserves tool declarations and system changes', async () => {
  const f = fixture()
  const plan = createWorkflowState({
    sessionId: f.ctx.sessionManager.getSessionId(),
    summary: 'Deliver the whole result',
    tasks: [{ id: 'task', role: 'developer-test', task: 'Implement the result', files: ['src'], acceptanceCriteria: ['checked'] }],
  })
  f.state.activeRole = { role: 'developer-test' }
  f.state.workflowState = setWorkflowHandoffPhase(startWorkflowTask(plan), 'executing')
  const delivery = createWorkflowDelivery(f.pi, f.state)
  const messages = transcript()
  const branch = messages.map((message, index) => ({ type: 'message', id: String(index), message }))
  f.ctx.sessionManager.getBranch = () => branch
  f.ctx.sessionManager.getLeafId = () => branch.at(-1).id
  const prefix = await f.runner.emitContext(messages)
  const owner = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'complete', name: 'task_workflow', arguments: { action: 'complete' } }], timestamp: 6 }
  await f.runner.emit({ type: 'message_end', message: owner })
  f.state.workflowState = completeWorkflowTask(f.state.workflowState, {
    taskId: 'task',
    completionSummary: 'Result ready',
    implementationRationale: 'Local change',
    verification: [{ check: 'fixture check', status: 'passed', details: 'Targeted check passed' }],
  })
  delivery.prepare('complete')
  const receipt = { role: 'toolResult', toolCallId: 'complete', toolName: 'task_workflow', content: [{ type: 'text', text: 'Completed' }], isError: false, timestamp: 7 }
  messages.push(owner, receipt)
  branch.push({ type: 'message', id: 'owner', message: owner }, { type: 'message', id: 'receipt', message: receipt })
  const before = structuredClone(messages)
  const output = await f.runner.emitContext(messages)
  assertSystemHistory(before, output)
  assert.deepEqual(output.slice(0, -1), [...prefix, owner, receipt])
  assert.equal(output.at(-1).customType, 'pi-init-workflow-delivery-basis')
  assert.match(output.at(-1).content, /Result ready/)
  assert.deepEqual(messages, before)
  assert.deepEqual(f.errors, [])
})

function wrapSections(sections) {
  return Object.fromEntries(Object.entries(sections).filter(([, value]) => Boolean(value)).map(([name, value]) => [name, `<${name}>\n${value}\n</${name}>`]))
}

function diffSections(previous, current) {
  const patch = {}
  for (const [name, value] of Object.entries(current)) if (previous[name] !== value)
    patch[name] = value
  for (const name of Object.keys(previous)) if (current[name] === undefined)
    patch[name] = null
  return Object.keys(patch).length > 0 ? patch : undefined
}

async function resumeThenConfirmArchitect({ temporaryRuntime = false } = {}) {
  const f = fixture()
  const messages = []
  const branch = []
  Object.assign(f.ctx.sessionManager, {
    getBranch: () => branch,
    getLeafId: () => branch.at(-1)?.id,
  })
  function append(entry) {
    branch.push({ parentId: branch.at(-1)?.id ?? null, id: String(branch.length + 1), ...entry })
  }
  function add(message) {
    messages.push(message)
    append(message.role === 'custom' ? { ...message, type: 'custom_message' } : { type: 'message', message })
  }
  const profile = { provider: 'test', model: 'test', role: 'developer-test', thinkingLevel: 'medium' }
  Object.assign(f.state, { activeRole: profile, roleRecoveryPending: true, roleContextGeneration: 1, roleTransitionGeneration: 1 })
  let isolated = false
  const view = createRoleContextView(f.state)
  createRoleContextPipeline(f.pi, f.state, { contextView: (event, ...args) => isolated ? { messages: event.messages.slice(-1) } : view.context(event, ...args) })
  const routing = createRuntimeRoutingContext(f.state, { getActiveRole: () => f.state.activeRole })
  f.pi.on('context_with_system', routing.contextWithSystem)
  function startRun(keepRuntime = false) {
    const start = { type: 'before_agent_start', systemPromptOptions: { sections: {} } }
    routing.beforeAgentStart(start, f.ctx)
    const sections = wrapSections(start.systemPromptOptions.sections)
    if (keepRuntime)
      sections.pi_init_runtime = getCurrentSystemMessage(messages).sections.pi_init_runtime
    add({ role: 'system', content: '', sections: diffSections(getCurrentSystemMessage(messages)?.sections ?? {}, sections), timestamp: branch.length })
  }

  append({ type: 'custom', customType: 'pi-init-role-recovery', data: { status: 'pending', reason: 'reload' } })
  startRun()
  add({ role: 'user', content: 'Plan the implementation', timestamp: 2 })
  const recovering = await f.runner.emitContext(messages)
  const switchRole = { role: 'assistant', provider: 'test', model: 'test', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'switch', name: 'switch_role', arguments: { role: 'architect' } }], timestamp: 3 }
  await f.runner.emit({ type: 'message_end', message: switchRole })
  add(switchRole)
  Object.assign(f.state, { activeRole: { ...profile, role: 'architect', thinkingLevel: 'max' }, roleRecoveryPending: false, roleTransitionGeneration: 2 })
  append({ type: 'custom', customType: 'pi-init-role-recovery', data: { status: 'acknowledged', role: 'architect' } })
  const identity = { sessionId: f.ctx.sessionManager.getSessionId(), handoffId: 'handoff', fromRole: 'developer-test', role: 'architect', contextGeneration: 1, roleTransitionGeneration: 2 }
  add({ role: 'toolResult', toolCallId: 'switch', toolName: 'switch_role', content: [{ type: 'text', text: 'Confirmed' }], isError: false, details: { ...f.state.activeRole, requestedRole: 'architect', reused: false, terminate: true, handoffId: identity.handoffId }, timestamp: 4 })
  startRun(temporaryRuntime)
  add({ role: 'custom', customType: 'pi-init-role-handoff', content: 'Architect handoff', details: identity, display: false, timestamp: 5 })
  return { ...f, add, startRun, messages, branch, recovering, isolate() {
    isolated = true
  } }
}

async function dispatchAfterRecovery({ keepRuntime = false } = {}) {
  const f = await resumeThenConfirmArchitect({ temporaryRuntime: true })
  const confirmed = await f.runner.emitContext(f.messages)
  assert.equal(confirmed.at(-2).customType, 'pi-init-role-recovery-confirmed')
  assert.match(confirmed.at(-1).sections.pi_init_runtime, /当前职责：架构设计/)
  f.add({ ...assistant('Plan ready'), provider: 'test', model: 'test', stopReason: 'stop', timestamp: 6 })
  const prefix = await f.runner.emitContext(f.messages)
  assert.deepEqual(prefix.slice(0, confirmed.length), confirmed)
  const plan = createWorkflowState({
    sessionId: f.ctx.sessionManager.getSessionId(),
    summary: 'Implement the plan',
    tasks: [{ id: 'new-task', role: 'developer-test', task: 'Implement', files: ['src'], acceptanceCriteria: ['Verified'] }],
  })
  const workflow = setWorkflowHandoffPhase(startWorkflowTask(plan), 'executing')
  f.add({ role: 'assistant', provider: 'test', model: 'test', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'plan', name: 'task_workflow', arguments: { action: 'plan' } }], timestamp: 7 })
  f.add({ role: 'toolResult', toolCallId: 'plan', toolName: 'task_workflow', content: [{ type: 'text', text: 'Planned' }], isError: false, details: workflow, timestamp: 8 })
  f.state.workflowState = workflow
  f.state.activeRole = { ...f.state.activeRole, role: 'developer-test', thinkingLevel: 'high' }
  f.state.roleTransitionGeneration++
  f.startRun(keepRuntime)
  f.add({ role: 'custom', customType: 'pi-init-workflow-task', content: 'New task', details: workflowHandoffIdentity(workflow), display: false, timestamp: 10 })
  return { ...f, prefix }
}

test('同模型派单保留恢复提示、确认和原运行状态，最新职责生效且后续只追加', async () => {
  const f = await dispatchAfterRecovery()
  const original = structuredClone(f.messages)
  const task = structuredClone(f.state.workflowState)
  const dispatched = await f.runner.emitContext(f.messages)
  assert.deepEqual(dispatched.slice(0, f.prefix.length), f.prefix)
  assert.equal(dispatched.length, original.length + 3)
  assert.match(getCurrentSystemMessage(dispatched).sections.pi_init_runtime, /开发测试.*\n.*new-task/)
  assert.equal(dispatched.at(-1).details.handoffId, task.handoff.handoffId)
  assert.deepEqual(await f.runner.emitContext(dispatched), dispatched)
  assert.deepEqual(await f.runner.emitContext(f.messages), dispatched)
  assert.deepEqual(f.messages, original)
  assert.deepEqual(f.state.workflowState, task)
  const reply = { ...assistant('Current task only'), provider: 'test', model: 'test', timestamp: 11 }
  f.add(reply)
  assert.deepEqual(await f.runner.emitContext(f.messages), [...dispatched, reply])
  assert.deepEqual(f.errors, [])
})

test('派单时宿主还未写入新状态，沿用原前缀并在末尾补齐最新职责', async () => {
  const f = await dispatchAfterRecovery({ keepRuntime: true })
  const dispatched = await f.runner.emitContext(f.messages)
  assert.deepEqual(dispatched.slice(0, f.prefix.length), f.prefix)
  assert.match(dispatched.at(-1).sections.pi_init_runtime, /开发测试.*\n.*new-task/)
  assert.equal(dispatched.at(-2).customType, 'pi-init-workflow-task')
  assert.deepEqual(await f.runner.emitContext(f.messages), dispatched)
  assert.deepEqual(f.errors, [])
})

test('恢复历史不能跨模型、重试或失效的任务身份，新的恢复门始终优先', async () => {
  for (const problem of ['provider', 'model', 'mixed', 'retry', 'missing', 'pending', 'failed', 'branch']) {
    const f = await dispatchAfterRecovery()
    if (problem === 'provider' || problem === 'model') {
      f.ctx.model[problem === 'model' ? 'id' : 'provider'] = 'other'
      f.state.activeRole[problem] = 'other'
    }
    if (problem === 'mixed')
      f.messages.find(message => message.role === 'assistant').model = 'other'
    if (problem === 'retry')
      f.state.workflowState.recoveryGeneration++
    if (problem === 'missing')
      f.branch.pop()
    if (problem === 'pending')
      f.state.roleRecoveryPending = true
    if (problem === 'failed')
      f.state.roleRecoveryPersistenceFailed = true
    if (problem === 'branch')
      await f.runner.emit({ type: 'session_tree', oldLeafId: 'old', newLeafId: 'new' })
    const output = await f.runner.emitContext(f.messages)
    assert.ok(!output.some(message => message.customType === 'pi-init-role-recovery-confirmed'), problem)
    assert.equal(output.filter(message => message.customType === ROLE_RECOVERY_MESSAGE_TYPE).length, problem === 'pending' ? 1 : 0, problem)
    assert.ok(!output.some(message => message.sections?.pi_init_runtime?.includes('当前职责：架构设计')), problem)
    if (problem === 'pending') {
      assert.match(getCurrentSystemMessage(output).sections.pi_init_runtime, /职责恢复：pending/)
      assert.equal(f.state.roleRecoveryPending, true)
    }
    assert.deepEqual(f.errors, [])
  }
})

test('已核对的末任务完成后继续追加，再次压缩必须重新确认才能写入', async () => {
  const f = await dispatchAfterRecovery()
  const dispatched = await f.runner.emitContext(f.messages)
  f.state.workflowState = completeWorkflowTask(f.state.workflowState, {
    taskId: 'new-task',
    completionSummary: 'Implemented',
    implementationRationale: 'Reuse the current API',
    verification: [{ check: 'test', status: 'passed', details: 'Passed' }],
  })
  f.add({ role: 'assistant', provider: 'test', model: 'test', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'done', name: 'task_workflow', arguments: { action: 'complete' } }], timestamp: 11 })
  f.add({ role: 'toolResult', toolCallId: 'done', toolName: 'task_workflow', content: [{ type: 'text', text: 'Done' }], isError: false, details: f.state.workflowState, timestamp: 12 })
  f.startRun()
  f.add({ role: 'user', content: 'What changed?', timestamp: 13 })
  const follow = await f.runner.emitContext(f.messages)
  assert.deepEqual(follow.slice(0, dispatched.length), dispatched)
  assert.match(getCurrentSystemMessage(follow).sections.pi_init_runtime, /无活动工作流/)

  const recovery = createRoleRecovery({ ...f.pi, appendEntry() {} }, f.state)
  await f.runner.emit({ type: 'session_compact', reason: 'threshold' })
  const pending = await f.runner.emitContext(f.messages)
  assert.equal(pending.filter(message => message.customType === ROLE_RECOVERY_MESSAGE_TYPE).length, 1)
  assert.ok(!pending.some(message => message.customType === 'pi-init-role-recovery-confirmed'))
  assert.match(getCurrentSystemMessage(pending).sections.pi_init_runtime, /职责恢复：pending/)
  assert.equal(recovery.guardToolCall({ toolName: 'write' }, f.ctx)?.code, 'ROLE_RECOVERY_REQUIRED')
  recovery.acknowledge('developer-test')
  assert.equal(recovery.guardToolCall({ toolName: 'write' }, f.ctx), undefined)
  assert.deepEqual(f.errors, [])
})

test('recovered same-model architect handoff retains the original recovery notice and appends confirmation once', async () => {
  const f = await resumeThenConfirmArchitect()
  const before = structuredClone(f.messages)
  const gateIndex = f.recovering.findIndex(message => message.customType === ROLE_RECOVERY_MESSAGE_TYPE)
  assert.ok(gateIndex >= 0)
  const confirmed = await f.runner.emitContext(f.messages)
  assert.deepEqual(confirmed.slice(0, f.recovering.length), f.recovering, 'the actual notice must stay in the old request prefix')
  assert.deepEqual(confirmed[gateIndex + 1], before.find(message => message.role === 'assistant'))
  const handoffIndex = confirmed.findIndex(message => message.customType === 'pi-init-role-handoff')
  assert.ok(handoffIndex > gateIndex)
  assert.match(JSON.stringify(confirmed.slice(handoffIndex + 1)), /已确认/, 'the current request must end with confirmation after the handoff')
  assert.match(getCurrentSystemMessage(confirmed).sections.pi_init_runtime, /当前职责：架构设计/)
  assert.match(getCurrentSystemMessage(confirmed).sections.pi_init_runtime, /职责恢复：已确认/)
  assert.deepEqual(f.messages, before)

  f.add({ role: 'assistant', content: [{ type: 'toolCall', id: 'r', name: 'read', arguments: { path: 'src/main.ts' } }], timestamp: 6 })
  f.add({ role: 'toolResult', toolCallId: 'r', toolName: 'read', content: [{ type: 'text', text: 'file content' }], isError: false, timestamp: 7 })
  const next = await f.runner.emitContext(f.messages)
  assert.deepEqual(next.slice(0, confirmed.length), confirmed)
  assert.deepEqual(next.slice(confirmed.length), f.messages.slice(-2), 'the follow-up must only append the new call and result')
  assert.deepEqual(f.errors, [])
})

test('recovery notices from the ordinary request cannot reappear in an isolated task or another branch', async () => {
  for (const boundary of ['task', 'branch']) {
    const f = await resumeThenConfirmArchitect()
    const confirmed = await f.runner.emitContext(f.messages)
    const handoffIndex = confirmed.findIndex(message => message.customType === 'pi-init-role-handoff')
    const confirmation = confirmed.slice(handoffIndex + 1).filter(message => message.role !== 'system')
    if (boundary === 'task') {
      f.isolate()
      f.add({ role: 'custom', customType: 'pi-init-workflow-task', content: 'Isolated task', display: false, timestamp: 6 })
    }
    else {
      const oldLeafId = f.branch.at(-1).id
      f.branch.length = 0
      f.messages.length = 0
      f.state.roleContextGeneration++
      f.add({ role: 'user', content: 'Different branch', timestamp: 7 })
      await f.runner.emit({ type: 'session_tree', oldLeafId, newLeafId: f.branch.at(-1).id })
    }
    const output = await f.runner.emitContext(f.messages)
    assert.ok(!output.some(message => message.customType === ROLE_RECOVERY_MESSAGE_TYPE), boundary)
    for (const notice of confirmation)
      assert.ok(!output.some(message => message.customType === notice.customType), boundary)
    assert.deepEqual(f.errors, [])
  }
})

test('SDK runtime routing preserves leading and historical system prefix across same-model role handoffs', async () => {
  const f = fixture()
  f.state.activeRole = { role: 'developer-test', provider: f.ctx.model.provider, model: f.ctx.model.id, thinkingLevel: 'high' }
  const routing = createRuntimeRoutingContext(f.state, {
    getActiveRole: () => f.state.activeRole,
  })
  f.pi.on('context_with_system', routing.contextWithSystem)

  const event1 = { type: 'before_agent_start', systemPromptOptions: { sections: {} } }
  routing.beforeAgentStart(event1, f.ctx)
  const messages = [
    { role: 'system', content: 'Stable host instructions', sections: wrapSections(event1.systemPromptOptions.sections), toolsAdded: [tool('read'), tool('edit')], timestamp: 0 },
    { role: 'user', content: 'Inspect bug', timestamp: 1 },
  ]
  const req1 = await f.runner.emitContext(messages)
  assert.deepEqual(req1, messages)

  // Switch role on the same model with a different thinking level (developer-test/high -> architect/max)
  messages.push(assistant('Switching to architect'))
  f.state.activeRole = { role: 'architect', provider: f.ctx.model.provider, model: f.ctx.model.id, thinkingLevel: 'max' }
  const event2 = { type: 'before_agent_start', systemPromptOptions: { sections: {} } }
  routing.beforeAgentStart(event2, f.ctx)
  const patch2 = diffSections(getCurrentSystemMessage(messages).sections, wrapSections(event2.systemPromptOptions.sections))
  assert.ok(patch2?.pi_init_runtime)
  messages.push(
    { role: 'system', content: '', sections: patch2, timestamp: 2 },
    { role: 'custom', customType: 'pi-init-role-handoff', content: 'handoff', display: false, timestamp: 3 },
  )
  const beforeReq2 = structuredClone(messages)
  const req2 = await f.runner.emitContext(messages)
  assert.deepEqual(req2, beforeReq2, 'role handoff must not rewrite leading or historical system messages')
  assert.deepEqual(req2.slice(0, req1.length), req1, 'all prior cached prefix messages must stay byte-identical')
  assert.match(getCurrentSystemMessage(req2).sections.pi_init_runtime, /当前职责：架构设计/)

  // Switch back (architect/max -> developer-test/high)
  messages.push(assistant('Back to implementation'))
  f.state.activeRole = { role: 'developer-test', provider: f.ctx.model.provider, model: f.ctx.model.id, thinkingLevel: 'high' }
  const event3 = { type: 'before_agent_start', systemPromptOptions: { sections: {} } }
  routing.beforeAgentStart(event3, f.ctx)
  const patch3 = diffSections(getCurrentSystemMessage(messages).sections, wrapSections(event3.systemPromptOptions.sections))
  messages.push(
    { role: 'system', content: '', sections: patch3, timestamp: 4 },
    { role: 'custom', customType: 'pi-init-role-handoff', content: 'handoff back', display: false, timestamp: 5 },
  )
  const req3 = await f.runner.emitContext(messages)
  assert.deepEqual(req3.slice(0, req2.length), req2, 'switching back must keep the entire architect prefix intact')
  assert.match(getCurrentSystemMessage(req3).sections.pi_init_runtime, /当前职责：开发测试/)
  assert.deepEqual(f.errors, [])
})

test('a new Pi runtime update supersedes the completed task delta without removing it', async () => {
  const f = fixture()
  const routing = createRuntimeRoutingContext(f.state, { getActiveRole: () => f.state.activeRole })
  f.pi.on('context_with_system', routing.contextWithSystem)
  f.state.workflowState = { workflowId: 'finished', status: 'completed', tasks: [{ id: 'done', status: 'completed' }] }
  const messages = [
    { role: 'system', content: '', sections: { pi_init_runtime: 'Running' }, timestamp: 0 },
    { role: 'user', content: 'Finish', timestamp: 1 },
  ]
  const report = await f.runner.emitContext(messages)
  assert.match(report.at(-1).sections.pi_init_runtime, /无活动工作流/)
  f.state.userStopRequested = true
  const event = { systemPromptOptions: { sections: {} } }
  routing.beforeAgentStart(event, f.ctx)
  const suffix = [
    assistant('Done'),
    { role: 'system', content: '', sections: event.systemPromptOptions.sections, timestamp: 3 },
    { role: 'user', content: 'What happened?', timestamp: 4 },
  ]
  messages.push(...suffix)
  const follow = await f.runner.emitContext(messages)
  assert.deepEqual(follow, [...report, ...suffix])
  assert.match(getCurrentSystemMessage(follow).sections.pi_init_runtime, /自动执行已暂停/)
  f.state.roleContextGeneration++
  assert.deepEqual(await f.runner.emitContext(messages), messages)
  assert.deepEqual(f.errors, [])
})

test('SDK in-run runtime updates stay anchored without mutating messages[0] across follow-up turns', async () => {
  const f = fixture()
  f.state.roleRecoveryPending = true
  f.state.activeRole = { role: 'developer-test', provider: f.ctx.model.provider, model: f.ctx.model.id, thinkingLevel: 'high' }
  const routing = createRuntimeRoutingContext(f.state, {
    getActiveRole: () => f.state.activeRole,
  })
  f.pi.on('context_with_system', routing.contextWithSystem)
  const event1 = { type: 'before_agent_start', systemPromptOptions: { sections: {} } }
  routing.beforeAgentStart(event1, f.ctx)

  const messages = [
    { role: 'system', content: 'Stable host instructions', sections: wrapSections(event1.systemPromptOptions.sections), toolsAdded: [tool('read')], timestamp: 0 },
    { role: 'user', content: 'Continue', timestamp: 1 },
  ]
  const req1 = await f.runner.emitContext(messages)
  assert.deepEqual(req1, messages)

  // Same-run recovery confirmation (no before_agent_start)
  f.state.roleRecoveryPending = false
  messages.push(
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'switch_role', arguments: { role: 'developer-test' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'switch_role', content: [{ type: 'text', text: 'confirmed' }], isError: false, timestamp: 3 },
  )
  const req2 = await f.runner.emitContext(messages)
  assert.deepEqual(req2[0], req1[0], 'leading system message must remain untouched')
  assert.deepEqual(req2.slice(0, messages.length), messages)
  assert.equal(req2.length, messages.length + 1)
  assert.equal(req2.at(-1).role, 'system')
  assert.match(getCurrentSystemMessage(req2).sections.pi_init_runtime, /职责恢复：已确认/)

  // Follow-up turn in the same run keeps the delta anchored at index 4
  messages.push(
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: {} }], timestamp: 4 },
    { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 5 },
  )
  const req3 = await f.runner.emitContext(messages)
  assert.deepEqual(req3.slice(0, req2.length), req2, 'in-run delta must stay anchored so follow-up turns preserve cache')
  assert.deepEqual(req3.slice(req2.length), messages.slice(4))

  // Second in-run state change appends a second anchored delta without moving the first
  f.state.userStopRequested = true
  const req4 = await f.runner.emitContext(messages)
  assert.deepEqual(req4.slice(0, req3.length), req3)
  assert.equal(req4.length, req3.length + 1)
  assert.match(getCurrentSystemMessage(req4).sections.pi_init_runtime, /自动执行已暂停/)
  assert.deepEqual(await f.runner.emitContext(structuredClone(req4)), req4)
  assert.deepEqual(await f.runner.emitContext(messages), req4, 'rechecking a projected request must retain both anchors')

  // Reverting the second state change before any new message pops the redundant tail delta
  f.state.userStopRequested = false
  const req5 = await f.runner.emitContext(messages)
  assert.deepEqual(req5, req3)

  // Respect explicit removal of pi_init_runtime
  const removed = [...messages, { role: 'system', content: '', sections: { pi_init_runtime: null }, timestamp: 6 }]
  assert.deepEqual(await f.runner.emitContext(removed), removed)
  assert.deepEqual(f.errors, [])
})
