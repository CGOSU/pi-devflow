import { TASK_MEMORY_ENTRY, TASK_MEMORY_LIMITS, TASK_MEMORY_MESSAGE, TASK_OBSERVATION_DERIVATION } from '../src/task-memory-protocol.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskMemoryRuntime, readTaskSourceObservation, taskMemoryText } from '../extensions/workflow/task-memory-runtime.ts'
import { registerSourceReceipts, sourceReceiptsOnBranch } from '../extensions/workflow/source-receipts.ts'
import { registerObservations } from '../extensions/observations.ts'
import { OBSERVATION_ENTRY, observationRecord } from '../extensions/session/observation-archive.ts'
import { createRoleContextPipeline } from '../extensions/role/role-context-pipeline.ts'
import { createRoleContextView } from '../extensions/role/role-context-view.ts'
import { createWorkflowToolBinding } from '../extensions/workflow/workflow-tool-binding.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowActions } from '../extensions/workflow/workflow-actions.ts'
import { createRepeatedRejectionGuard } from '../extensions/workflow/workflow-status-polling.ts'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { createWorkflowState } from './support/workflow-fixtures.js'
import { withTempDirectory } from './support/temp-directory.js'
import { hydrateWorkflowState } from '../src/workflow.ts'

function fixture() {
  const handlers = new Map()
  const identity = { workflowId: 'wf', planVersion: 0, sessionId: 'session', recoveryGeneration: 0, taskId: 'task', attemptId: 'attempt', handoffId: 'handoff' }
  const state = createExtensionRuntimeState()
  state.activeRole = { role: 'developer-test', provider: 'test', model: 'model', thinkingLevel: 'high' }
  state.workflowState = { version: 7, executor: 'local', authority: 'local', plan: { summary: 'work', constraints: [] }, nudgeCount: 0, revisions: [], subworkflowHistory: [], createdAt: 0, updatedAt: 0, ...identity, status: 'running', currentTaskId: 'task', tasks: [{ id: 'task', role: 'developer-test', status: 'in_progress' }], handoff: { ...identity, phase: 'executing' } }
  let branch = [{ type: 'custom_message', id: 'anchor', customType: 'pi-init-workflow-task', details: identity, content: 'task', timestamp: '2026-01-01T00:00:00Z' }]
  let serial = 0, fail = false, stops = 0, progress = 0
  const notices = []
  const pi = { on(name, fn) {
    handlers.set(name, [...(handlers.get(name) ?? []), fn])
  }, sendMessage(message, options) {
    assert.equal(options.triggerTurn, false)
    branch.push({ type: 'custom_message', id: 'summary-' + (++serial), ...message })
  }, appendEntry(customType, data) {
    if (fail)
      throw new Error('disk failure')
    branch.push({ type: 'custom', customType, data: structuredClone(data), id: 'snapshot-' + (++serial), parentId: branch.at(-1)?.id })
  } }
  const ctx = { cwd: process.cwd(), isProjectTrusted: () => true, sessionManager: { getSessionId: () => 'session', getBranch: () => branch, getEntry: id => branch.find(entry => entry.id === id) }, ui: { notify: (...args) => notices.push(args) } }
  const binding = createWorkflowToolBinding(pi, state)
  const runtime = createTaskMemoryRuntime(pi, state, binding, () => {
    stops++
  }, undefined, () => {
    assert.equal(branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data.progressRevision, progress + 1)
    progress++
  })
  async function emit(name, event = {}) {
    let result
    for (const fn of handlers.get(name) ?? []) result = await fn(event, ctx) ?? result
    return result
  }
  async function commit(text = 'Tests 91 passed', isError = false, command = 'verify', metadata = {}) {
    const n = ++serial
    const toolName = metadata.toolName ?? 'bash'
    const message = { role: 'assistant', stopReason: 'toolUse', timestamp: n, provider: 'test', model: 'model', content: [{ type: 'toolCall', id: 'call-' + n, name: toolName, arguments: { command } }] }
    await emit('before_provider_request')
    await emit('message_start', { message })
    branch.push({ type: 'message', id: 'message-' + n, message })
    await emit('message_end', { message })
    const result = { role: 'toolResult', toolCallId: 'call-' + n, toolName, isError, content: [{ type: 'text', text }], timestamp: n, ...metadata }
    branch.push({ type: 'message', id: 'result-' + n, message: result })
    const event = { type: 'turn_end', outcome: 'completed', message, messageEntryId: 'message-' + n, toolResults: [result], toolResultEntryIds: ['result-' + n] }
    await emit('turn_end', event)
    return event
  }
  return { pi, state, ctx, runtime, binding, identity, emit, commit, notices, get branch() {
    return branch
  }, setBranch(value) {
    branch = value
  }, setFail(value) {
    fail = value
  }, get stops() {
    return stops
  }, get progress() {
    return progress
  } }
}
function checkpoint(id) {
  return { step: 'package', accomplished: [{ summary: 'Historical test result', evidenceIds: [id] }], remaining: ['generate patch'], blockers: [], nextStep: 'generate patch' }
}

test('来源 ID 跟随已落盘的结果，精简、换角色和重载均不回填旧历史或改写正文', async () => {
  const f = fixture()
  const old = (await f.commit()).toolResults[0]
  registerSourceReceipts(f.pi, f.state, f.binding)
  registerObservations({ ...f.pi, registerTool() {} }, f.state)
  const text = 'verify snapshot\n'.repeat(900)
  const event = await f.commit(text)
  const [result] = event.toolResults
  const [id] = event.toolResultEntryIds
  const length = f.branch.length
  await f.emit('turn_end', event)
  assert.equal(f.branch.length, length)
  const archive = observationRecord({ root: result.toolCallId, call: result.toolCallId, tool: 'bash', scope: 'test' }, text, 'session')
  f.pi.appendEntry(OBSERVATION_ENTRY, archive)
  const raw = [old, result]
  async function project(messages) {
    return (await f.emit('context_with_system', { messages })).messages
  }
  const first = await project(raw)
  assert.deepEqual(first[0], old)
  assert.match(first[1].content[0].text, new RegExp(archive.id))
  assert.ok(first[1].content[0].text.length < text.length)
  assert.deepEqual(first[1].content.slice(1), [{ type: 'text', text: '来源ID=' + id }])
  assert.deepEqual(result.content, [{ type: 'text', text }])
  assert.equal(f.runtime.read(f.ctx, [id]).evidence[0].text.includes('来源ID='), false)
  f.state.activeRole = undefined
  f.setBranch(structuredClone(f.branch))
  assert.deepEqual(await project(structuredClone(raw)), first)
  assert.deepEqual(await project(first), first)
  const altered = { ...result, content: [{ type: 'text', text: 'other' }] }
  assert.deepEqual(await project([altered]), [altered])
  f.branch.push({ type: 'context_edit', targetId: id })
  assert.equal((await project(raw))[1].content.length, 1)
})

test('失败、未知结果、控制调用和纯回查不附来源，混合脚本附顶层结果 ID', async () => {
  const child = (name, n, status = 'ok') => ({ id: 'call-1/' + n, name, status, durationMs: 1, arguments: {} })
  const script = (...calls) => ({ toolName: 'codemode', nestedCalls: { complete: true, calls } })
  const recall = child('devflow_obs_recall', 1)
  for (const metadata of [
    { isError: true },
    { details: { outcomeUnknown: true } },
    { toolName: 'task_workflow' },
    { toolName: 'devflow_obs' },
    script(child('bash', 1, 'error')),
    script(recall),
    { toolName: 'codemode', details: { calls: [recall] } },
  ]) {
    const f = fixture()
    registerSourceReceipts(f.pi, f.state, f.binding)
    await f.commit('same output', false, 'test', metadata)
    assert.equal(sourceReceiptsOnBranch(f.branch), undefined)
  }
  const f = fixture()
  registerSourceReceipts(f.pi, f.state, f.binding)
  const event = await f.commit('checked', false, 'test', script(recall, child('bash', 2)))
  const [result] = event.toolResults
  assert.equal(sourceReceiptsOnBranch(f.branch)(result, result).content.at(-1).text, '来源ID=result-1')
})

test('同一轮并行工具只标注成功的原始条目，重复回执不复用 ID', async () => {
  const f = fixture()
  registerSourceReceipts(f.pi, f.state, f.binding)
  const calls = ['a', 'b', 'c'].map(id => ({ id, type: 'toolCall', name: 'bash', arguments: { command: id } }))
  const message = { role: 'assistant', stopReason: 'toolUse', timestamp: 1, content: calls }
  await f.emit('before_provider_request')
  await f.emit('message_start', { message })
  f.branch.push({ type: 'message', id: 'owner', message })
  await f.emit('message_end', { message })
  const toolResults = calls.map(({ id }) => ({
    role: 'toolResult',
    toolCallId: id,
    toolName: 'bash',
    isError: id === 'b',
    timestamp: 2,
    content: [{ type: 'text', text: 'same output' }],
  }))
  const toolResultEntryIds = toolResults.map(item => 'entry-' + item.toolCallId)
  toolResults.forEach((result, index) => f.branch.push({ type: 'message', id: toolResultEntryIds[index], message: result }))
  await f.emit('turn_end', { outcome: 'completed', message, messageEntryId: 'owner', toolResults, toolResultEntryIds })
  const attach = sourceReceiptsOnBranch(f.branch)
  const texts = [...toolResults, toolResults[0]].map(result => attach(result, result).content.at(-1).text)
  assert.deepEqual(texts, ['来源ID=entry-a', 'same output', '来源ID=entry-c', 'same output'])
})

test('来源绑定失效、记录不匹配或标记写入失败均保留原来的执行和核验路径', async () => {
  for (const reason of ['stale', 'mismatch', 'disk', 'recovery', 'trust']) {
    const f = fixture()
    const event = await f.commit()
    const [id] = event.toolResultEntryIds
    registerSourceReceipts(f.pi, f.state, reason === 'stale' ? { source: () => undefined } : f.binding)
    if (reason === 'mismatch')
      event.toolResults = [{ ...event.toolResults[0], timestamp: 999 }]
    if (reason === 'disk')
      f.setFail(true)
    f.state.roleRecoveryPending = reason === 'recovery'
    f.ctx.isProjectTrusted = () => reason !== 'trust'
    await f.emit('turn_end', event)
    assert.equal(sourceReceiptsOnBranch(f.branch), undefined)
    assert.equal(f.stops, 0)
    assert.equal(f.state.workflowState.tasks[0].status, 'in_progress')
    f.state.roleRecoveryPending = false
    f.ctx.isProjectTrusted = () => true
    assert.deepEqual(f.runtime.verificationSources(f.ctx, [id]), [id])
  }
})

test('来源纠错只认可超过历史最佳的有效来源，重复、删项和来回切换都不续期', async () => {
  const f = fixture()
  const results = []
  for (let i = 0; i < 4; i++)
    results.push((await f.commit('output ' + i, i === 3)).toolResultEntryIds[0])
  const [a, b, c, failed] = results
  for (const action of ['complete', 'checkpoint']) {
    function decisions(sets) {
      const guard = createRepeatedRejectionGuard(f.pi, f.state)
      return sets.map((ids, index) => {
        const input = checkpoint(a)
        input.accomplished[0].evidenceIds = ids
        let decision
        assert.throws(() => action === 'complete'
          ? f.runtime.verificationSources(f.ctx, ids)
          : f.runtime.checkpoint(f.ctx, f.identity, input, 0), (error) => {
          const event = { toolName: 'task_workflow', toolCallId: 'reject-' + index, action, code: error.code, error }
          decision = guard.observe(event, f.ctx).stop
          assert.equal(guard.observe(event, f.ctx).stop, decision, '同一调用只计一次')
          assert.equal(JSON.stringify(error).includes(a), false, '错误不携带可序列化的来源 ID')
          return error.code === (action === 'complete' ? 'TASK_MEMORY_VERIFICATION_INVALID' : 'TASK_MEMORY_SOURCE_MISSING')
        })
        return decision
      })
    }
    const first = [a, 'x', 'y', 'z']
    const second = [a, b, 'y', 'z']
    assert.deepEqual(decisions([first, second, [a, b, c, 'z']]), [false, false, false])
    assert.deepEqual(decisions([first, second, first, second]), [false, false, false, true])
    for (const other of [[a, 'x'], [a, a, 'x'], [b, c, 'x'], [a, failed, 'x'], [a, b, 'x', 'y', 'z']])
      assert.deepEqual(decisions([first, other, other]), [false, false, true])
  }
  assert.equal(f.branch.some(entry => entry.customType === TASK_MEMORY_ENTRY && entry.data.checkpoint), false)
})

test('real persisted results survive reload and can be read without replaying commands', async () => {
  const f = fixture()
  const event = await f.commit()
  const before = f.branch.filter(entry => entry.customType === TASK_MEMORY_ENTRY).length
  await f.emit('turn_end', event)
  assert.equal(f.branch.filter(entry => entry.customType === TASK_MEMORY_ENTRY).length, before)
  const memory = f.runtime.read(f.ctx).memory
  assert.equal(memory.observations[0].outcome, 'tool-ok')
  const restored = createTaskMemoryRuntime({ on() {}, appendEntry() {
    assert.fail('read must not persist or execute')
  } }, f.state, f.binding)
  assert.match(restored.read(f.ctx, [memory.observations[0].id]).evidence[0].text, /91 passed/)
  assert.equal(f.state.workflowState.tasks[0].status, 'in_progress')
})
test('unhashable tool input or output cannot be used as task evidence', async () => {
  for (const missing of ['input', 'output']) {
    const f = fixture()
    const event = await f.commit()
    const [id] = event.toolResultEntryIds
    f.setBranch(f.branch.filter(entry => entry.customType !== TASK_MEMORY_ENTRY))
    if (missing === 'input')
      delete event.message.content[0].arguments
    else delete event.toolResults[0].content

    assert.equal(f.runtime.read(f.ctx, [id]).reason, 'TASK_MEMORY_SOURCE_MISSING', missing)
    assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0), {
      code: 'TASK_MEMORY_SOURCE_MISSING',
    })
    assert.equal(
      f.branch.some(entry => entry.customType === TASK_MEMORY_ENTRY),
      false,
    )
  }
})

test('a result persisted before the memory write can be recovered without executing it again', async () => {
  const f = fixture()
  await f.commit()
  f.setBranch(f.branch.filter(entry => entry.customType !== TASK_MEMORY_ENTRY))
  const read = f.runtime.read(f.ctx)
  assert.equal(read.memory.observations.length, 1)
  assert.match(taskMemoryText(read), /91 passed/)
})
test('checkpoint rejects fake sources, stale revisions, old identities and recovery gates', async () => {
  const f = fixture()
  await f.commit()
  const observation = f.runtime.read(f.ctx).memory.observations[0]
  const id = observation.id
  const before = structuredClone(f.branch)
  for (const invalid of ['fake', observation.toolCallId, observation.messageEntryId])
    assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(invalid), 0), error => error.code === 'TASK_MEMORY_SOURCE_MISSING')
  assert.deepEqual(f.branch, before, 'rejected sources must not persist a checkpoint')
  assert.throws(() => f.runtime.checkpoint(f.ctx, { ...f.identity, attemptId: 'old' }, checkpoint(id), 0), error => error.code === 'TASK_MEMORY_IDENTITY_INVALID')
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0), error => error.code === 'TASK_MEMORY_REVISION_STALE')
  f.state.roleRecoveryPending = true
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 1), error => error.code === 'TASK_MEMORY_IDENTITY_INVALID')
})
test('snapshot corruption and branch changes cannot revive unsupported evidence', async () => {
  const f = fixture()
  await f.commit()
  const saved = f.branch.at(-1)
  saved.data.observations[0].summary = 'fabricated success'
  assert.equal(f.runtime.read(f.ctx).status, 'unavailable')
  f.setBranch([{ type: 'custom', id: 'other', customType: 'unrelated', data: {} }])
  assert.equal(f.runtime.read(f.ctx).memory.observations.length, 0)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint('fake'), 0), error => error.code === 'TASK_MEMORY_IDENTITY_INVALID')
})
test('malformed checkpoint errors remain specific and never persist progress', async () => {
  const f = fixture()
  await f.commit()
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  const before = structuredClone(f.branch)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, { ...checkpoint(id), blockers: 'none' }, 0), error => error.code === 'TASK_MEMORY_INPUT_TYPE' && error.message.includes('checkpoint.blockers'))
  assert.deepEqual(f.branch, before)
  assert.equal(f.progress, 0)
})
test('corrupt newest snapshots never fall back to older available memory', async () => {
  for (const corrupt of [(memory) => {
    memory.version = 2
  }, (memory) => {
    memory.identity.attemptId = ''
  }, (memory) => {
    memory.observations[0].id = 'missing'
  }]) {
    const f = fixture()
    await f.commit()
    const previous = structuredClone(f.branch.at(-1).data)
    f.pi.appendEntry(TASK_MEMORY_ENTRY, previous)
    corrupt(f.branch.at(-1).data)
    const before = structuredClone(f.branch)
    const view = f.runtime.read(f.ctx)
    assert.equal(view.status, 'unavailable')
    assert.equal(view.memory, undefined)
    assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(previous.observations[0].id), 0))
    assert.deepEqual(f.branch, before)
  }
})
test('damaged historical identities cannot be skipped when checking prior progress', async () => {
  const f = fixture()
  await f.commit()
  const valid = structuredClone(f.branch.at(-1).data)
  f.branch.at(-1).data.identity.attemptId = ''
  f.pi.appendEntry(TASK_MEMORY_ENTRY, valid)
  assert.equal(f.runtime.read(f.ctx).status, 'available')
  const before = structuredClone(f.branch)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(valid.observations[0].id), 0), error => error.code === 'TASK_MEMORY_SNAPSHOT_INVALID' && error.message.includes('memory.identity.attemptId'))
  assert.deepEqual(f.branch, before)
  assert.equal(f.progress, 0)
})
test('paused identity recovery refuses a damaged latest snapshot without clearing safety guards', async () => {
  const f = fixture()
  await f.commit()
  f.pi.appendEntry(TASK_MEMORY_ENTRY, f.branch.at(-1).data)
  f.branch.at(-1).data.identity.handoffId = ''
  f.state.workflowState.status = 'paused'
  f.state.workflowState.pauseReason = 'task-blocked'
  f.state.workflowState.tasks[0].status = 'blocked'
  f.state.workflowState.tasks[0].outcomeUnknown = true
  delete f.state.workflowState.currentTaskId
  delete f.state.workflowState.handoff
  f.state.roleRecoveryPending = true
  f.state.userStopRequested = true
  const before = structuredClone(f.state.workflowState)
  assert.equal(f.runtime.read(f.ctx).status, 'unavailable')
  await f.emit('before_agent_start')
  await f.emit('before_agent_start')
  assert.equal(f.stops, 1)
  assert.deepEqual(f.state.workflowState, before)
  assert.equal(f.state.roleRecoveryPending, true)
  assert.equal(f.state.userStopRequested, true)
})
test('source lookup rejects malformed anchor identities rather than accepting a partial scope match', async () => {
  const f = fixture()
  const event = await f.commit()
  const id = event.toolResultEntryIds[0]
  assert.equal(readTaskSourceObservation(f.branch, id, f.identity)?.id, id)
  f.branch[0].details = { ...f.identity, handoffId: undefined }
  assert.equal(readTaskSourceObservation(f.branch, id, f.identity), undefined)
  assert.equal(f.runtime.read(f.ctx, [id]).status, 'unavailable')
})
test('write failure never acknowledges progress or changes the original tool result', async () => {
  const f = fixture()
  f.setFail(true)
  const event = await f.commit()
  assert.equal(event.toolResults[0].isError, false)
  assert.equal(f.runtime.read(f.ctx).status, 'unavailable')
  assert.equal(f.stops, 1)
  assert.equal(f.branch.filter(entry => entry.customType === TASK_MEMORY_ENTRY).length, 0)
})
test('declared file hashes detect untracked changes without pretending to prove all test dependencies', async () => {
  const f = fixture()
  const cwd = await mkdtemp(join(tmpdir(), 'task-memory-'))
  f.ctx.cwd = cwd
  try {
    await writeFile(join(cwd, 'new.ts'), 'first')
    await f.commit()
    const id = f.runtime.read(f.ctx).memory.observations[0].id
    f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0, ['new.ts'])
    assert.equal(f.runtime.read(f.ctx).applicability, 'matches-checkpoint-files')
    await writeFile(join(cwd, 'new.ts'), 'second')
    assert.equal(f.runtime.read(f.ctx).applicability, 'changed')
    assert.match(f.runtime.read(f.ctx, [id]).evidence[0].text, /91 passed/)
    assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 1, ['../outside']))
  }
  finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
test('long success and failure summaries remain bounded and checkpoint references remain readable', async () => {
  const f = fixture()
  await f.commit('old failure'.repeat(3000), true)
  await f.commit('x'.repeat(6000) + ' Tests 91 passed')
  const view = f.runtime.read(f.ctx)
  assert.equal(view.status, 'available')
  assert.ok(view.memory.observations.every(item => item.summary.length <= TASK_MEMORY_LIMITS.observationSummary))
  const id = view.memory.observations.at(-1).id
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  for (let i = 0; i < 20; i++) await f.commit('status unchanged')
  assert.ok(f.runtime.read(f.ctx).memory.observations.some(item => item.id === id))
  assert.match(f.runtime.read(f.ctx, [id]).evidence[0].text, /91 passed/)
})

test('执行中按需列出已核实的来源和版本，保留首尾与失败标记，不重发任务历史', async () => {
  const f = fixture()
  const actions = createWorkflowActions(f.state, { taskMemory: f.runtime, roleRuntime: {} })
  f.state.workflowState.tasks[0].startedAt = 1
  f.state.workflowState.tasks[0].executionStartedAt = 1
  f.state.workflowState.handoff.startedAt = 1
  for (let i = 0; i < 16; i++)
    await f.commit(`check-${i} ` + '中文'.repeat(200) + ` end-${i}`, i === 0)
  const before = structuredClone(f.branch)
  const query = () => actions.runTaskWorkflowAction({ action: 'status', detail: 'sources' }, undefined, f.ctx)
  const result = await query()
  const body = result.content[0].text
  const index = JSON.parse(body.split('\n').find(line => line.startsWith('{"revision":')))
  assert.equal(index.revision, 0)
  assert.equal(index.taskId, 'task')
  assert.equal(index.omittedObservations, 0)
  assert.deepEqual(index.observations.map(({ id, outcome }) => [id, outcome]), result.details.taskMemory.memory.observations.map(({ id, outcome }) => [id, outcome]))
  assert.equal(index.observations[0].outcome, 'tool-error')
  assert.match(index.observations[15].summary, /check-15 .*….* end-15/)
  assert.ok(Buffer.byteLength(body) < 6 * 1024)
  assert.doesNotMatch(body, /toolCallId|messageEntryId|inputHash|outputHash|attemptId/)
  const specific = await actions.runTaskWorkflowAction({ action: 'status', detail: 'sources', evidenceIds: [index.observations[1].id] }, undefined, f.ctx)
  assert.match(specific.content[0].text, /check-1 中文/)
  assert.doesNotMatch(specific.content[0].text, /check-15 /)
  f.state.roleRecoveryPending = true
  const guarded = await query()
  assert.match(guarded.content[0].text, /ROLE_RECOVERY_PENDING|恢复/)
  assert.doesNotMatch(guarded.content[0].text, /check-15/)
  assert.deepEqual(f.branch, before)
})

test('task_workflow checkpoint persists progress and status reads evidence without completing or dispatching', async () => {
  const f = fixture()
  await f.commit()
  const actions = createWorkflowActions(f.state, { taskMemory: f.runtime, dispatch: {}, report: { formatWorkflowState: () => 'task running' }, roleRuntime: { activeRoleFor: () => f.state.activeRole }, coordination: { status: () => undefined } })
  const before = structuredClone({ branch: f.branch, workflow: f.state.workflowState })
  const full = await actions.runTaskWorkflowAction({ action: 'status', detail: 'full' }, undefined, f.ctx)
  const json = full.content[0].text.split('\n').find(line => line.startsWith('{"revision":'))
  assert.ok(json, 'full status must expose source IDs and revision in model-visible text')
  const memory = JSON.parse(json)
  const id = memory.observations[0].id
  assert.equal(f.branch.find(entry => entry.id === id)?.message.role, 'toolResult')
  assert.deepEqual({ branch: f.branch, workflow: f.state.workflowState }, before, 'discovering checkpoint inputs must remain read-only')
  const result = await actions.runTaskWorkflowAction({ ...f.identity, action: 'checkpoint', checkpoint: checkpoint(id), expectedMemoryRevision: memory.revision }, undefined, f.ctx)
  assert.equal(result.details.taskMemory.memory.revision, 1)
  assert.equal(result.terminate, undefined)
  assert.match(result.content[0].text, /任务仍在执行，未暂停/)
  assert.match(result.content[0].text, /用户明确要求交接.*block/)
  assert.match(result.content[0].text, /expectedMemoryRevision=1/)
  assert.doesNotMatch(result.content[0].text, /91 passed|toolCallId/)
  assert.equal(result.details.taskMemory.memory.observations[0].id, id)
  assert.deepEqual(f.state.workflowState, before.workflow, 'saving progress must not pause or otherwise change execution state')
  await f.commit('unrequested observation')
  const status = await actions.runTaskWorkflowAction({ action: 'status', evidenceIds: [id] }, undefined, f.ctx)
  assert.match(status.content[0].text, /91 passed/)
  assert.match(status.content[0].text, /generate patch/)
  assert.doesNotMatch(status.content[0].text, /unrequested observation/)
  assert.equal(f.state.workflowState.status, 'running')
  assert.equal(f.state.workflowState.tasks[0].status, 'in_progress')
})
test('rephrasing a checkpoint changes its write revision but not evidence progress', async () => {
  const f = fixture()
  await f.commit()
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  const first = f.runtime.read(f.ctx).memory
  f.runtime.checkpoint(f.ctx, f.identity, { ...checkpoint(id), nextStep: 'generate the same patch' }, first.revision)
  const next = f.runtime.read(f.ctx).memory
  assert.equal(next.revision, first.revision + 1)
  assert.equal(next.progressRevision, first.progressRevision)
  assert.equal(f.progress, 1)
})

test('checkpoint progress is notified only after persistence and old sources cannot renew it', async () => {
  const f = fixture()
  const first = (await f.commit('first result')).toolResultEntryIds[0]
  assert.equal(f.progress, 0)
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(first), 0)
  assert.equal(f.progress, 1)
  const repeated = (await f.commit('same command with different elapsed time')).toolResultEntryIds[0]
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(repeated), 1)
  assert.equal(f.progress, 1)
  const second = (await f.commit('second result', false, 'verify-next-step')).toolResultEntryIds[0]
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(second), 2)
  assert.equal(f.progress, 2)
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(first), 3)
  assert.equal(f.progress, 2, 'the first result was consumed before the immediately previous checkpoint')
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(first), 4)
  assert.equal(f.progress, 2, 'identical checkpoints are idempotent')
  const restored = createTaskMemoryRuntime(f.pi, f.state, f.binding, undefined, undefined, () => assert.fail('reload must not renew old progress'))
  restored.checkpoint(f.ctx, f.identity, checkpoint(repeated), 4)
  assert.equal(restored.read(f.ctx).memory.progressRevision, 2)
})

test('structured nested failures cannot renew progress or change historical observation classification', async () => {
  const cases = [
    { nestedCalls: { complete: true, calls: [{ id: 'root/1', name: 'bash', status: 'error', durationMs: 1 }] } },
    { nestedCalls: { complete: false, calls: [{ id: 'root/1', name: 'bash', status: 'unfinished', durationMs: 1 }] } },
    { details: { calls: [{ id: 'root/1', name: 'bash', status: 'error', durationMs: 1 }] } },
    { details: { exit_code: 7 } },
  ]
  for (const metadata of cases) {
    const f = fixture()
    const failed = (await f.commit('outer script finished', false, 'batch', { toolName: 'codemode', ...metadata })).toolResultEntryIds[0]
    assert.equal(f.runtime.read(f.ctx).memory.observations[0].outcome, 'tool-error', 'observations use the same failure rule as progress')
    assert.throws(() => f.runtime.verificationSources(f.ctx, [failed]), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID', JSON.stringify(metadata))
    f.runtime.checkpoint(f.ctx, f.identity, checkpoint(failed), 0)
    assert.equal(f.progress, 0, JSON.stringify(metadata))
    const restored = createTaskMemoryRuntime(f.pi, f.state, f.binding)
    assert.equal(restored.read(f.ctx).status, 'available')
    const succeeded = (await f.commit('batch succeeded', false, 'batch', { toolName: 'codemode', nestedCalls: { complete: true, calls: [] } })).toolResultEntryIds[0]
    f.runtime.checkpoint(f.ctx, f.identity, checkpoint(succeeded), 1)
    assert.equal(f.progress, 1, 'the earlier failed batch does not consume later successful progress')
  }
})

test('successful nested argument omission is not classified as failed progress', async () => {
  const f = fixture()
  const id = (await f.commit('batch succeeded', false, 'batch', { toolName: 'codemode', nestedCalls: { complete: false, calls: [{ id: 'call-1/1', name: 'read', status: 'ok', durationMs: 1, argumentsBytes: 9000 }] } })).toolResultEntryIds[0]
  assert.equal(f.runtime.read(f.ctx).memory.observations[0].outcome, 'tool-ok')
  assert.deepEqual(f.runtime.verificationSources(f.ctx, [id]), [id])
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  assert.equal(f.progress, 1)
})
test('paused recovery can read historical memory without reviving the old handoff', async () => {
  const f = fixture()
  await f.commit()
  f.state.workflowState.status = 'paused'
  f.state.workflowState.recoveryGeneration++
  delete f.state.workflowState.handoff
  f.state.roleRecoveryPending = true
  const view = f.runtime.read(f.ctx)
  assert.equal(view.status, 'available')
  assert.match(taskMemoryText(view), /91 passed/)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(view.memory.observations[0].id), 0), error => error.code === 'TASK_MEMORY_IDENTITY_INVALID')
})

test('registered extension records SDK results and binds checkpoint without injecting live memory', async () => {
  await withTempDirectory(async (cwd) => {
    const workflow = createWorkflowState({ sessionId: 'test-session', summary: 'memory integration', tasks: [{ id: 'first', role: 'developer-test', task: 'generate patch', files: ['patches/'], acceptanceCriteria: ['patch generated'] }] })
    const h = createExtensionHarness([{ type: 'custom', customType: 'pi-init-workflow', data: workflow }], { cwd, trusted: true, deferSendMessagePersistence: true })
    h.context.hasPendingMessages = () => false
    try {
      await emitExtensionEvent(h, 'session_start')
      await emitExtensionEvent(h, 'agent_start')
      const sent = h.sentMessages.findLast(item => item.message.customType === 'pi-init-workflow-task').message
      const anchor = { role: 'custom', customType: sent.customType, content: sent.content, details: sent.details, display: false, timestamp: 1 }
      await emitExtensionEvent(h, 'message_start', { message: anchor })
      h.persistSentMessage(sent)
      await emitExtensionEvent(h, 'before_provider_request')
      const message = { role: 'assistant', stopReason: 'toolUse', timestamp: 2, content: [{ type: 'toolCall', id: 'verify', name: 'bash', arguments: { command: 'verify' } }] }
      await emitExtensionEvent(h, 'message_start', { message })
      h.branch.push({ type: 'message', id: 'sdk-assistant', message })
      await emitExtensionEvent(h, 'message_end', { message })
      const result = { role: 'toolResult', toolName: 'bash', toolCallId: 'verify', isError: false, content: [{ type: 'text', text: 'Tests 91 passed' }], timestamp: 3 }
      h.branch.push({ type: 'message', id: 'sdk-result', message: result })
      await emitExtensionEvent(h, 'turn_end', { type: 'turn_end', outcome: 'completed', message, messageEntryId: 'sdk-assistant', toolResults: [result], toolResultEntryIds: ['sdk-result'] })
      assert.ok(h.branch.some(entry => entry.customType === TASK_MEMORY_ENTRY))
      const tool = h.tools.find(item => item.name === 'task_workflow')
      const sources = await tool.execute('sources', { action: 'status', detail: 'sources' }, undefined, undefined, h.context)
      assert.match(sources.content[0].text, /"id":"sdk-result".*"outcome":"tool-ok"/)
      const status = await tool.execute('status', { action: 'status', evidenceIds: ['sdk-result'] }, undefined, undefined, h.context)
      assert.match(status.content[0].text, /91 passed/)
      const params = { action: 'checkpoint', expectedMemoryRevision: 0, checkpoint: checkpoint('sdk-result') }
      await emitExtensionEvent(h, 'before_provider_request')
      const checkpointMessage = { role: 'assistant', timestamp: 4, content: [{ type: 'toolCall', id: 'save-memory', name: 'task_workflow', arguments: params }] }
      await emitExtensionEvent(h, 'message_start', { message: checkpointMessage })
      await emitExtensionEvent(h, 'message_end', { message: checkpointMessage })
      const saved = await tool.execute('save-memory', params, undefined, undefined, h.context)
      assert.equal(saved.details.taskMemory.memory.revision, 1)
      assert.doesNotMatch(saved.content[0].text, /91 passed/)
      const expanded = tool.renderResult(saved, { expanded: true }, h.context.ui.theme, { isError: false }).render(300).join('\n')
      assert.match(expanded, /91\s+passed/)
      let messages = [{ role: 'user', content: 'finish patch', timestamp: 0 }, anchor, message, result]
      for (const handler of h.handlers.get('context_with_system') ?? []) {
        const projected = await handler({ type: 'context_with_system', messages }, h.context)
        if (projected?.messages)
          messages = projected.messages
      }
      assert.equal(messages.filter(item => item.customType === TASK_MEMORY_MESSAGE).length, 0)
      assert.deepEqual(messages.find(item => item.role === 'toolResult' && item.toolCallId === 'verify').content, [
        { type: 'text', text: 'Tests 91 passed' },
        { type: 'text', text: '来源ID=sdk-result' },
      ])
      assert.deepEqual(result.content, [{ type: 'text', text: 'Tests 91 passed' }])
      assert.doesNotMatch(status.content[0].text, /来源ID=sdk-result/)
      assert.match(JSON.stringify(messages), /91 passed/)
      assert.match(JSON.stringify(messages), /generate patch/)
      assert.equal(h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data.tasks[0].status, 'in_progress')
      const complete = { action: 'complete', completionSummary: 'patch produced', implementationRationale: 'minimal change', verification: [{ check: 'fixture check', status: 'passed', details: 'historical command result checked' }], evidenceIds: ['sdk-result'] }
      await emitExtensionEvent(h, 'before_provider_request')
      const finishMessage = { role: 'assistant', timestamp: 5, content: [{ type: 'toolCall', id: 'complete-memory', name: 'task_workflow', arguments: complete }] }
      await emitExtensionEvent(h, 'message_start', { message: finishMessage })
      await emitExtensionEvent(h, 'message_end', { message: finishMessage })
      await tool.execute('complete-memory', complete, undefined, undefined, h.context)
      const completed = h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
      assert.deepEqual(completed.tasks[0].verificationEvidenceIds, ['sdk-result'])
      const restored = hydrateWorkflowState(completed)
      assert.equal(restored.ok, true)
      assert.deepEqual(restored.value.tasks[0].verificationEvidenceIds, ['sdk-result'])
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('ordinary observations and checkpoints leave the model history prefix unchanged', async () => {
  const f = fixture()
  const pipeline = createRoleContextPipeline(f.pi, f.state, { taskMemory: f.runtime })
  await f.emit('before_agent_start') // The initial handoff has no observations to restore.
  await f.commit()
  const messages = [{ role: 'user', content: 'work', timestamp: 0 }, ...f.branch.filter(entry => entry.type === 'message').map(entry => entry.message)]
  const prefix = structuredClone(messages)
  assert.equal(pipeline.context({ type: 'context', messages }, f.ctx), undefined)
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  await f.commit('new observation')
  assert.equal(await f.emit('before_agent_start'), undefined)
  assert.equal(pipeline.context({ type: 'context', messages }, f.ctx), undefined)
  assert.deepEqual(messages, prefix)
  assert.equal(f.branch.some(entry => entry.customType === TASK_MEMORY_MESSAGE), false)
  assert.match(f.runtime.read(f.ctx, [id]).evidence[0].text, /91 passed/)
})

test('recovery summaries are captured once per boundary, not refreshed by tool results', async () => {
  const f = fixture()
  await f.commit()
  const summary = (await f.emit('before_agent_start')).message
  assert.equal(summary.customType, TASK_MEMORY_MESSAGE)
  assert.match(summary.content, /91 passed/)
  const frozen = structuredClone(summary)
  await f.commit('later observation')
  assert.equal(await f.emit('before_agent_start'), undefined)
  assert.deepEqual(summary, frozen)
  await f.emit('session_compact')
  const compacted = f.branch.findLast(entry => entry.customType === TASK_MEMORY_MESSAGE)
  assert.match(compacted.content, /later observation/)
  assert.equal(await f.emit('before_agent_start'), undefined)
  await f.emit('session_tree')
  const restored = (await f.emit('before_agent_start')).message
  assert.match(restored.content, /later observation/)
  assert.equal(await f.emit('before_agent_start'), undefined)
})

test('compacted paused views retain the persisted summary only after validating the workflow snapshot', async () => {
  const f = fixture()
  await f.commit()
  f.state.workflowState.status = 'paused'
  f.state.workflowState.recoveryGeneration++
  delete f.state.workflowState.handoff
  f.state.roleRecoveryPending = true
  delete f.state.workflowState.currentTaskId
  Object.assign(f.state.workflowState.tasks[0], {
    task: 'generate patch',
    files: ['patches/'],
    acceptanceCriteria: ['patch generated'],
    status: 'blocked',
    blockReason: 'paused for recovery',
  })
  const saved = hydrateWorkflowState(f.state.workflowState)
  assert.equal(saved.ok, true, JSON.stringify(saved))
  f.pi.appendEntry('pi-init-workflow', f.state.workflowState)
  const summary = { role: 'custom', ...(await f.emit('before_agent_start')).message, timestamp: 10 }
  const user = { role: 'user', content: 'continue safely', timestamp: 11 }
  const messages = [summary, user] // Compaction omitted the old handoff message.
  const view = createRoleContextView(f.state)
  const projected = view.context({ type: 'context', messages }, f.ctx)
  assert.ok(projected.messages.includes(summary))
  assert.ok(projected.messages.includes(user))
  assert.equal(f.state.roleRecoveryPending, true)
  assert.equal(f.state.workflowState.handoff, undefined)
  f.state.workflowState.sessionId = 'another-session'
  const rejected = view.context({ type: 'context', messages }, f.ctx)
  assert.equal(rejected.messages.includes(summary), false)
  assert.ok(rejected.messages.includes(user))
})

test('paused recovery snapshots remain historical and corruption still stops execution', async () => {
  const f = fixture()
  await f.commit()
  f.state.workflowState.status = 'paused'
  f.state.workflowState.recoveryGeneration++
  delete f.state.workflowState.handoff
  f.state.roleRecoveryPending = true
  const summary = (await f.emit('before_agent_start')).message
  assert.match(summary.content, /91 passed/)
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0), error => error.code === 'TASK_MEMORY_IDENTITY_INVALID')
  f.branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data.observations[0].summary = 'fabricated success'
  await f.emit('session_start')
  const invalid = (await f.emit('before_agent_start')).message
  assert.doesNotMatch(invalid.content, /91 passed/)
  assert.equal(f.stops, 1)
})

test('a not-yet-persisted dispatch anchor does not cause a false recovery failure', async () => {
  const f = fixture()
  f.setBranch([])
  assert.equal(await f.emit('before_agent_start'), undefined)
  assert.equal(f.stops, 0)
  f.setBranch([{ type: 'custom_message', id: 'anchor', customType: 'pi-init-workflow-task', details: f.identity }])
  await f.commit()
  assert.equal(await f.emit('before_agent_start'), undefined)
  assert.equal(f.stops, 0)
})

test('archived source IDs remain readable and can support a later checkpoint', async () => {
  const f = fixture()
  await f.commit('Tests 91 passed')
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  for (let i = 0; i < 20; i++) await f.commit('later observation ' + i)
  assert.equal(f.runtime.read(f.ctx).memory.observations.some(item => item.id === id), false)
  assert.match(f.runtime.read(f.ctx, [id]).evidence[0].text, /91 passed/)
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  assert.ok(f.runtime.read(f.ctx).memory.observations.some(item => item.id === id))
})

test('another task or sibling branch cannot supply evidence to this checkpoint', async () => {
  const f = fixture()
  await f.commit()
  f.branch.push({ type: 'custom_message', id: 'other-anchor', customType: 'pi-init-workflow-task', details: { ...f.identity, taskId: 'other' } })
  f.branch.push({ type: 'message', id: 'other-message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'other-call', name: 'bash', arguments: {} }] } })
  f.branch.push({ type: 'message', id: 'other-result', message: { role: 'toolResult', toolCallId: 'other-call', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'other task passed' }] } })
  assert.equal(f.runtime.read(f.ctx, ['other-result']).reason, 'TASK_MEMORY_SOURCE_MISSING')
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint('other-result'), 0), error => error.code === 'TASK_MEMORY_SOURCE_MISSING')
  const memorySnapshot = f.branch.find(entry => entry.customType === TASK_MEMORY_ENTRY)
  f.setBranch([f.branch[0], memorySnapshot])
  assert.equal(f.runtime.read(f.ctx).status, 'unavailable')
})
test('failed checkpoint write cannot return an ack or advance the saved revision', async () => {
  const f = fixture()
  await f.commit()
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  f.setFail(true)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0), error => error.code === 'TASK_MEMORY_WRITE_FAILED')
  assert.equal(f.branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data.revision, 0)
  assert.equal(f.stops, 1)
  assert.equal(f.progress, 0)
})

test('missing checkpoint revision is reported accurately with a usable revision', async () => {
  const f = fixture()
  await f.commit()
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id)), error => error.code === 'TASK_MEMORY_REVISION_REQUIRED' && error.message.includes('expectedMemoryRevision=0'))
  assert.equal(f.runtime.read(f.ctx).memory.revision, 0)
  assert.match(taskMemoryText(f.runtime.read(f.ctx)), /expectedMemoryRevision=0/)
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  assert.throws(() => f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0), error => error.code === 'TASK_MEMORY_REVISION_STALE')
})

test('verification sources reject missing or failed receipts without claiming test semantics', async () => {
  const f = fixture()
  await f.commit('command returned successfully')
  const good = f.runtime.read(f.ctx).memory.observations[0].id
  await f.commit('failed test', true)
  const bad = f.runtime.read(f.ctx).memory.observations.at(-1).id
  const unknown = (await f.commit('no confirmation', false, 'publish', { details: { outcomeUnknown: true } })).toolResultEntryIds[0]
  assert.deepEqual(f.runtime.verificationSources(f.ctx, [good, good]), [good])
  for (const ids of [[bad], [unknown], ['fake'], []]) assert.throws(() => f.runtime.verificationSources(f.ctx, ids), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID')
  assert.equal(f.state.workflowState.tasks[0].status, 'in_progress')
})
test('successful evidence requires one ordered owner and receipt within the same handoff', async () => {
  for (const problem of ['later-owner', 'duplicate-call', 'duplicate-receipt', 'failed-receipt', 'duplicate-entry', 'aborted', 'error', 'error-message', 'different-handoff', 'missing-owner-id', 'blank-call-id']) {
    const f = fixture()
    const event = await f.commit()
    const [id] = event.toolResultEntryIds
    const [anchor, owner, result] = f.branch
    if (problem === 'later-owner') {
      const later = structuredClone(owner)
      owner.message.content[0].name = 'edit'
      f.branch.push({ ...later, id: 'later' })
    }
    if (problem === 'duplicate-call')
      owner.message.content.push(structuredClone(owner.message.content[0]))
    if (problem === 'duplicate-receipt' || problem === 'failed-receipt')
      f.branch.push({ ...result, id: 'second', message: { ...result.message, isError: problem === 'failed-receipt' } })
    if (problem === 'duplicate-entry')
      f.branch.push({ type: 'custom', id, customType: 'unrelated' })
    if (problem === 'aborted' || problem === 'error')
      owner.message.stopReason = problem
    if (problem === 'error-message')
      owner.message.errorMessage = 'interrupted'
    if (problem === 'different-handoff')
      f.branch.splice(2, 0, { ...anchor, id: 'other', details: { ...anchor.details, handoffId: 'other' } })
    if (problem === 'missing-owner-id')
      delete owner.id
    if (problem === 'blank-call-id') {
      owner.message.content[0].id = ' '
      result.message.toolCallId = ' '
    }
    f.setBranch([...f.branch])
    assert.equal(readTaskSourceObservation(f.branch, id, f.identity)?.id, id, problem)
    assert.throws(() => f.runtime.verificationSources(f.ctx, [id]), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID', problem)
  }
})

test('a partial nested receipt needs valid SDK evidence of omitted arguments to qualify for sharing', async () => {
  for (const child of [{ arguments: {} }, { argumentsBytes: 1 }, { argumentsBytes: 9000, id: 'different/1' }]) {
    const f = fixture()
    const nestedCalls = { complete: false, calls: [{ id: 'call-1/1', name: 'read', status: 'ok', durationMs: 1, ...child }] }
    const [id] = (await f.commit('observed', false, 'batch', { toolName: 'codemode', nestedCalls })).toolResultEntryIds
    assert.equal(f.runtime.read(f.ctx, [id]).evidence[0].text, 'observed')
    assert.throws(() => f.runtime.verificationSources(f.ctx, [id]), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID')
  }
})

test('closing an issue requires evidence from this attempt while ordinary references remain task scoped', async () => {
  const f = fixture()
  const [previous] = (await f.commit('earlier check')).toolResultEntryIds
  const next = { ...f.identity, attemptId: 'retry', handoffId: 'retry-handoff', recoveryGeneration: 1 }
  Object.assign(f.state.workflowState.tasks[0], { startedAt: 1, executionStartedAt: 1 })
  Object.assign(f.state.workflowState, { recoveryGeneration: 1, handoff: { ...next, phase: 'executing', startedAt: 1 } })
  f.branch.push({ type: 'custom_message', id: 'retry-anchor', customType: 'pi-init-workflow-task', details: next, content: 'retry' })
  const [current] = (await f.commit('new check')).toolResultEntryIds
  const ids = [previous, current]
  const actions = createWorkflowActions(f.state, { taskMemory: f.runtime, roleRuntime: {} })
  const lookup = await actions.runTaskWorkflowAction({ action: 'status', detail: 'sources' }, undefined, f.ctx)
  assert.match(lookup.content[0].text, /earlier check.*new check/)
  assert.deepEqual(f.runtime.verificationSources(f.ctx, ids, [current]), ids)
  assert.throws(() => f.runtime.verificationSources(f.ctx, ids, [previous]), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID')
  assert.equal(f.runtime.read(f.ctx, [previous]).evidence[0].text, 'earlier check')
})

test('only declared successful direct-dependency sources can be reused as historical observations', async () => {
  const f = fixture()
  await f.commit()
  const id = f.runtime.read(f.ctx).memory.observations[0].id
  const [failed] = (await f.commit('private failed check', false, 'verify', { details: { exitCode: 1 } })).toolResultEntryIds
  assert.equal(f.runtime.read(f.ctx, [failed]).evidence[0].text, 'private failed check')
  const previous = f.state.workflowState.tasks[0]
  previous.status = 'completed'
  // A persisted declaration from an earlier failure rule cannot override the actual result.
  previous.verificationEvidenceIds = [id, failed]
  f.state.workflowState.planVersion = 1
  f.state.workflowState.currentTaskId = 'next'
  f.state.workflowState.tasks.push({ id: 'next', role: 'developer-test', status: 'in_progress', dependsOn: ['task'] })
  const current = { ...f.identity, taskId: 'next', planVersion: 1, handoffId: 'next-handoff', attemptId: 'next-attempt' }
  f.state.workflowState.handoff = { ...current, phase: 'executing' }
  f.branch.push({ type: 'custom_message', id: 'next-anchor', customType: 'pi-init-workflow-task', details: current, content: 'next' })
  const withArchive = createTaskMemoryRuntime({ on() {} }, f.state, f.binding, undefined, () => assert.fail('a rejected local result must not resolve to an archived ID'))
  const denied = withArchive.read(f.ctx, [id, failed])
  assert.equal(denied.reason, 'TASK_MEMORY_SOURCE_MISSING')
  assert.equal(denied.evidence, undefined)
  assert.doesNotMatch(taskMemoryText(denied), /91 passed|private failed check/)
  assert.equal(taskMemoryText(f.runtime.read(f.ctx)), '')
  const observed = f.runtime.read(f.ctx, [id])
  assert.deepEqual(observed.memory.observations, [])
  assert.match(taskMemoryText(observed), /91 passed/)
  assert.doesNotMatch(taskMemoryText(observed), /private failed check/)
  assert.equal(observed.evidence[0].sourceTaskId, 'task')
  assert.equal(observed.evidence[0].historical, true)
  assert.match(observed.evidence[0].text, /91 passed/)
  assert.throws(() => f.runtime.verificationSources(f.ctx, [id]), error => error.code === 'TASK_MEMORY_VERIFICATION_INVALID')
  f.state.workflowState.tasks[1].dependsOn = []
  assert.equal(f.runtime.read(f.ctx, [id]).status, 'unavailable')
})

// Rewrite every memory snapshot as if an older plugin version (no derivation field) had written it.
function asLegacySnapshots(f, mutate = () => {}) {
  for (const entry of f.branch) {
    if (entry.customType !== TASK_MEMORY_ENTRY)
      continue
    delete entry.data.derivation
    for (const observation of entry.data.observations) mutate(observation)
  }
}

test('memory snapshots record the observation derivation they were written with', async () => {
  const f = fixture()
  await f.commit()
  assert.equal(f.branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data.derivation, TASK_OBSERVATION_DERIVATION)
})

test('an older observation derivation is re-derived on load instead of pausing the task', async () => {
  const f = fixture()
  const id = (await f.commit('outer script finished', false, 'batch', { toolName: 'codemode', nestedCalls: { complete: true, calls: [{ id: 'root/1', name: 'bash', status: 'error', durationMs: 1 }] } })).toolResultEntryIds[0]
  // Older plugin: different fingerprint width, summary bounding and failure rule.
  asLegacySnapshots(f, (observation) => {
    observation.outputHash = 'legacy'
    observation.summary = 'legacy summary'
    observation.outcome = 'tool-ok'
  })
  const before = structuredClone(f.branch)
  const view = f.runtime.read(f.ctx)
  assert.equal(view.status, 'available')
  assert.deepEqual(view.memory.observations, [readTaskSourceObservation(f.branch, id, f.identity)])
  assert.equal(view.memory.observations[0].outcome, 'tool-error')
  assert.deepEqual(f.branch, before, 'reading must not rewrite snapshots')
  assert.equal(f.stops, 0)
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(id), 0)
  const saved = f.branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data
  assert.equal(saved.derivation, TASK_OBSERVATION_DERIVATION)
  assert.notEqual(saved.observations[0].summary, 'legacy summary')
  assert.equal(f.progress, 0, 'a failed source is not progress')
})

test('an older derivation still rejects a source whose SDK identity differs', async () => {
  const f = fixture()
  await f.commit()
  asLegacySnapshots(f, (observation) => {
    observation.toolName = 'read'
  })
  assert.equal(f.runtime.read(f.ctx).status, 'unavailable')
})

test('re-derived history sources cannot make an unchanged rerun look like new progress', async () => {
  const f = fixture()
  const first = (await f.commit('first result')).toolResultEntryIds[0]
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(first), 0)
  assert.equal(f.progress, 1)
  asLegacySnapshots(f, (observation) => {
    observation.inputHash = 'legacy-' + observation.inputHash
    observation.outputHash = 'legacy'
  })
  const repeated = (await f.commit('same command with different elapsed time')).toolResultEntryIds[0]
  assert.equal(f.stops, 0, 'loading legacy snapshots after a new turn must not suspend the task')
  f.runtime.checkpoint(f.ctx, f.identity, checkpoint(repeated), 1)
  assert.equal(f.progress, 1)
})

test('turn-end snapshots are written per batch of results while reads still see every result', async () => {
  const f = fixture()
  const snapshots = () => f.branch.filter(entry => entry.customType === TASK_MEMORY_ENTRY).length
  const batch = TASK_MEMORY_LIMITS.snapshotEveryResults
  await f.commit('first')
  assert.equal(snapshots(), 1, 'the first result is saved at once')
  for (let i = 1; i < batch; i++) await f.commit('result ' + i, false, 'command-' + i)
  assert.equal(snapshots(), 1)
  assert.equal(f.runtime.read(f.ctx).memory.observations.length, batch)
  await f.commit('result ' + batch, false, 'command-' + batch)
  assert.equal(snapshots(), 2)
  assert.equal(f.stops, 0)
})

test('a batched snapshot derives the same memory as deriving every result from the branch', async () => {
  const f = fixture()
  for (let i = 0; i < TASK_MEMORY_LIMITS.recentObservations + 9; i++) await f.commit('result ' + i, false, 'command-' + i)
  const batched = f.runtime.read(f.ctx).memory
  assert.ok(batched.omittedObservations > 0, 'the run must evict observations to exercise batching')
  f.setBranch(f.branch.filter(entry => entry.customType !== TASK_MEMORY_ENTRY))
  const derived = f.runtime.read(f.ctx).memory
  assert.deepEqual(batched.observations, derived.observations)
  assert.equal(batched.omittedObservations, derived.omittedObservations)
})

test('after the user continues past a memory failure, a repeat warns once per continue instead of stopping again', async () => {
  const f = fixture()
  await f.commit()
  f.branch.findLast(entry => entry.customType === TASK_MEMORY_ENTRY).data.observations[0].summary = 'fabricated success'
  const warnings = () => f.notices.filter(([message]) => message.includes('任务记忆仍不可用')).length
  f.state.userStopRequested = true
  await f.emit('before_agent_start')
  assert.equal(f.stops, 1)
  assert.equal(warnings(), 0, 'no warning while the stop is still in effect')
  f.state.userStopRequested = false // the user continues
  await f.commit('next result', false, 'next-command')
  assert.equal(f.stops, 1, 'the same failure does not stop the task again')
  assert.equal(warnings(), 1)
  assert.match(f.notices.findLast(([message]) => message.includes('任务记忆仍不可用'))[0], /TASK_MEMORY_SOURCE_MISSING/)
  await f.commit('another result', false, 'another-command')
  assert.equal(warnings(), 1, 'one warning per continue')
  f.state.userStopGeneration++ // a later stop and continue
  await f.commit('later result', false, 'later-command')
  assert.equal(warnings(), 2)
  assert.equal(f.stops, 1)
})

test('with several blocked tasks and no current task, memory is read for the task that recorded it most recently', async () => {
  const f = fixture()
  await f.commit()
  const workflow = f.state.workflowState
  workflow.status = 'paused'
  workflow.recoveryGeneration++
  workflow.tasks[0].status = 'blocked'
  workflow.tasks.unshift({ id: 'earlier', role: 'developer-test', status: 'blocked' }) // listed first, no memory
  delete workflow.currentTaskId
  delete workflow.handoff
  const view = f.runtime.read(f.ctx)
  assert.equal(view.status, 'available')
  assert.equal(view.memory.identity.taskId, 'task')
  assert.match(taskMemoryText(view), /91 passed/)
})

test('repeated write failures after continuing warn once with TASK_MEMORY_WRITE_FAILED without repeating stop notice', async () => {
  const f = fixture()
  f.setFail(true)
  const stopNotices = () => f.notices.filter(([message]) => message.includes('自动推进已停止')).length
  const continueWarnings = () => f.notices.filter(([message]) => message.includes('任务记忆仍不可用')).length

  await f.commit('first result', false, 'cmd-1')
  assert.equal(f.stops, 1)
  assert.equal(stopNotices(), 1)
  assert.equal(continueWarnings(), 0)

  f.state.userStopGeneration++
  await f.commit('second result', false, 'cmd-2')
  assert.equal(f.stops, 1)
  assert.equal(stopNotices(), 1, 'does not claim auto-run stopped again after user continued')
  assert.equal(continueWarnings(), 1)
  assert.match(f.notices.findLast(([message]) => message.includes('任务记忆仍不可用'))[0], /TASK_MEMORY_WRITE_FAILED/)

  await f.commit('third result', false, 'cmd-3')
  assert.equal(stopNotices(), 1)
  assert.equal(continueWarnings(), 1)
})
