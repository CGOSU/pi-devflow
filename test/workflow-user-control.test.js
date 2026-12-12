import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, writeFile, symlink, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseWorkflowControlInput } from '../src/workflow-input-intent.ts'
import { createWorkflowUserControl } from '../extensions/workflow/workflow-user-control.ts'
import { createRepeatedRejectionGuard } from '../extensions/workflow/workflow-status-polling.ts'
import { registerWorkflowTool } from '../extensions/workflow/workflow-tool.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createWorkflowState, requestWorkflowReplan } from '../src/workflow.ts'
import { SESSION_HANDOFF_ENTRY } from '../src/session-handoff.ts'
import { withTempDirectory } from './support/temp-directory.js'
import { createReadTool, SessionManager } from '@earendil-works/pi-coding-agent'
import { createExtensionHarness, emitExtensionEvent, emitToolResult } from './support/extension-harness.js'
function fixture(cwd) {
  const state = createExtensionRuntimeState()
  state.workflowState = createWorkflowState({ sessionId: 's', workflowId: 'w', summary: '整体运行时收敛', tasks: [{ id: 'one', task: '收敛生命周期', role: 'developer-test', files: ['src'], acceptanceCriteria: ['安全停止'] }, { id: 'two', task: '补齐预算', role: 'developer-test', files: ['src'], acceptanceCriteria: ['预算可达'] }] }, 1)
  state.workflowState.status = 'running'
  state.workflowState.currentTaskId = 'one'
  state.workflowState.tasks[0].status = 'in_progress'
  state.workflowState.handoff = { workflowId: 'w', planVersion: 0, sessionId: 's', recoveryGeneration: 0, taskId: 'one', attemptId: 'a', handoffId: 'h', phase: 'executing', createdAt: 1 }
  const branch = []
  const notices = []
  let retired = 0
  const pi = { appendEntry(customType, data) {
    branch.push({ type: 'custom', customType, data })
  } }
  const ctx = { cwd, isProjectTrusted: () => true, sessionManager: { getSessionId: () => 's', getBranch: () => branch }, ui: { notify: (...args) => notices.push(args) }, abort() {} }
  const control = createWorkflowUserControl(pi, state, { retire: () => retired++ })
  return { state, branch, pi, ctx, control, notices, retired: () => retired }
}
test('明确停止及仅保存待办由运行时识别，讨论、否定和条件句不抢占任务', () => {
  for (const text of ['停止工作', '先停一下', '先停', '写进todo之后，停止工作', '把要做的和已经做了的输出到todo，这个过程不走任务流']) assert.ok(parseWorkflowControlInput(text), text)
  for (const text of ['不要停止工作，继续修复', '实现停止工作这个功能', '解释为什么停止工作', '修复完成后停止工作', '测试字符串：停止工作', '如何停止工作？', '修复完成后输出到todo', '实现输出到todo功能', '继续']) assert.equal(parseWorkflowControlInput(text), undefined, text)
})
test('停止和保存快照不需要切角、不修改工作流、不重放任务，保留已有TODO', async () => {
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    await writeFile(join(cwd, 'TODO.md'), '# 用户已有待办\n保留这段\n')
    const before = structuredClone(f.state.workflowState)
    assert.deepEqual(await f.control.input({ source: 'interactive', text: '写进todo之后，停止工作' }, f.ctx), { action: 'handled' })
    assert.equal(f.state.userStopRequested, true)
    assert.deepEqual(f.state.workflowState, before)
    assert.equal(f.retired(), 1)
    const text = await readFile(join(cwd, 'TODO.md'), 'utf8')
    assert.ok(text.startsWith('# 用户已有待办\n保留这段'))
    assert.ok(text.includes('整体运行时收敛'))
    assert.ok(text.includes('补齐预算'))
    const restored = createWorkflowUserControl(f.pi, f.state, { retire() {} })
    f.state.userStopRequested = false
    restored.restore(f.ctx)
    assert.equal(f.state.userStopRequested, true)
    for (const toolName of ['read', 'grep', 'find', 'ls']) {
      assert.equal(f.control.guardToolCall({ toolName, input: {} }), undefined)
    }
    for (const toolName of ['bash', 'ffgrep', 'fffind', 'graph_locate', 'obs_recall', 'codemode', 'file_review']) {
      assert.equal(f.control.guardToolCall({ toolName, input: {} })?.block, true)
    }
    assert.equal(f.control.guardToolCall({ toolName: 'task_workflow', input: { action: 'status' } }), undefined)
  })
})
test('停止记录失败仍停止本轮，恢复记录失败不解除停止；未知结果不获重试授权', async () => {
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    f.pi.appendEntry = () => {
      throw new Error('disk full')
    }
    f.control.suspend(f.ctx, 'user-stop')
    assert.equal(f.state.userStopRequested, true)
    assert.equal(f.control.resume(f.ctx), false)
    assert.equal(f.state.userStopRequested, true)
    assert.equal(f.state.workflowState.tasks[0].status, 'in_progress')
  })
})
test('非真实用户来源不改变停止状态，TODO符号链接不能写出项目', async () => {
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    assert.equal(await f.control.input({ source: 'extension', text: '停止工作' }, f.ctx), undefined)
    assert.equal(f.state.userStopRequested, false)
    await writeFile(join(cwd, 'outside.md'), 'unchanged')
    await symlink(join(cwd, 'outside.md'), join(cwd, 'TODO.md'))
    await f.control.input({ source: 'interactive', text: '写进todo之后，停止工作' }, f.ctx)
    assert.equal(await readFile(join(cwd, 'outside.md'), 'utf8'), 'unchanged')
    assert.equal(f.state.userStopRequested, true)
  })
})
test('重复拒绝按真实身份与调用去重，穿插读取不清空，正常身份变化重新评估', async () => {
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    const guard = createRepeatedRejectionGuard({ on() {} }, f.state)
    const reject = id => guard.observe({ toolName: 'switch_role', toolCallId: id, role: 'docs-commit', code: 'WORKFLOW_TASK_BOUNDARY_REQUIRED' }, f.ctx)
    assert.equal(reject('a').stop, false)
    assert.equal(reject('a').stop, false)
    assert.equal(reject('b').stop, false)
    assert.equal(reject('c').stop, true)
    f.state.workflowState.handoff.attemptId = 'new'
    assert.equal(reject('d').stop, false)
  })
})

test('重规划同批拒绝只计一次，真实只读结果可解围，换工具名不能绕过三轮止损', async () => {
  await withTempDirectory(async (cwd) => {
    const initial = createWorkflowState({ sessionId: 'test-session', summary: '补查规则', tasks: [
      { id: 'first', role: 'developer-test', task: '验证规则', files: ['src'], acceptanceCriteria: ['已核对'] },
    ] })
    const data = requestWorkflowReplan(initial, { direction: '核对规则再排期' })
    const model = { provider: 'openai-codex', id: 'gpt-5.6-sol', reasoning: true, thinkingLevelMap: { max: 'max' } }
    const h = createExtensionHarness([{ type: 'custom', customType: 'pi-init-workflow', data }], {
      cwd,
      trusted: true,
      model,
      allTools: [
        { name: 'ffgrep', sourceInfo: { scope: 'user', path: '/user/fff.ts', source: 'npm:@ff-labs/pi-fff' } },
        { name: 'untrusted_query' },
        { name: 'switch_role', sourceInfo: { path: '/devflow/index.ts' } },
        { name: 'task_workflow', sourceInfo: { path: '/devflow/index.ts' } },
      ],
    })
    async function turn(turnIndex, denied, read) {
      await emitExtensionEvent(h, 'turn_start', { turnIndex })
      const content = [...denied, ...(read ? [read.name] : [])].map((name, i) => ({
        type: 'toolCall',
        name,
        id: `call-${turnIndex}-${i}`,
        arguments: { path: 'src/' + i },
      }))
      const message = { role: 'assistant', stopReason: 'toolUse', content }
      await emitExtensionEvent(h, 'message_end', { message })
      const toolResults = []
      for (const [index, call] of content.entries()) {
        const result = await emitExtensionEvent(h, 'tool_call', { toolName: call.name, toolCallId: call.id, input: call.arguments })
        assert.equal(Boolean(result?.block), index < denied.length, call.name)
        toolResults.push({
          role: 'toolResult',
          toolName: call.name,
          toolCallId: call.id,
          isError: Boolean(result?.block || read?.failed),
          content: [{ type: 'text', text: result?.reason ?? 'rule' }],
        })
      }
      assert.equal(h.aborts.length, 0, '必须等整批工具返回再判断')
      await emitExtensionEvent(h, 'turn_end', { turnIndex, outcome: 'completed', message, toolResults, toolResultEntryIds: content.map(call => call.id) })
    }
    try {
      await emitExtensionEvent(h, 'session_start')
      await emitExtensionEvent(h, 'agent_start')
      assert.equal(lastWorkflow(h).continuation.phase, 'queued')
      await turn(0, Array.from({ length: 5 }, () => 'untrusted_query'))
      await turn(1, ['write'])
      await turn(2, ['untrusted_query'], { name: 'ffgrep' })
      await turn(3, ['edit'])
      await turn(4, ['untrusted_query'], { name: 'read', failed: true })
      assert.equal(h.branch.some(entry => entry.customType === 'pi-init-user-control'), false)
      assert.equal(await emitExtensionEvent(h, 'tool_call', { toolName: 'task_workflow', toolCallId: 'plan', input: { action: 'replan' } }), undefined)
      await turn(5, ['bash'])
      assert.equal(h.aborts.length, 1)
      assert.equal(lastStop(h).reason, 'repeated-guard-rejection')
      assert.equal(lastWorkflow(h).status, 'replanning')
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('重规划不采信旧交接、失败或没有子查询的脚本，成功子查询重新计数', () => {
  const { state, ctx } = fixture('.')
  state.activeRole = { role: 'architect' }
  state.workflowState = requestWorkflowReplan(createWorkflowState({
    sessionId: 's',
    summary: '验证重规划观察',
    tasks: [{ id: 'first', task: '查询', files: ['src'], acceptanceCriteria: ['已核对'] }],
  }), { direction: '查阅规范' })
  const continuation = state.workflowState.continuation
  Object.assign(continuation, { phase: 'queued', handoffId: 'first' })
  let stops = 0
  const handlers = new Map()
  const guard = createRepeatedRejectionGuard({ on(name, handler) {
    handlers.set(name, handler)
  } }, state, () => stops++)
  const reject = (toolCallId, toolName = 'unknown') => guard.observe({ toolCallId, toolName, code: 'WORKFLOW_EXECUTION_NOT_AUTHORIZED' }, ctx)
  function turn(turnIndex, calls = [], beforeEnd) {
    const id = 'call-' + turnIndex
    handlers.get('turn_start')?.({ turnIndex }, ctx)
    assert.equal(reject(id).stop, false)
    const toolResults = [
      { role: 'toolResult', toolName: 'unknown', toolCallId: id, isError: true, content: [] },
      { role: 'toolResult', toolName: 'architect_codemode', toolCallId: 'script', isError: false, nestedCalls: { complete: true, calls }, content: [{ type: 'text', text: 'ok' }] },
    ]
    const message = { role: 'assistant', content: toolResults.map(item => ({ type: 'toolCall', name: item.toolName, id: item.toolCallId })) }
    const event = { turnIndex, outcome: 'completed', message, toolResults, toolResultEntryIds: [id, 'script'] }
    beforeEnd?.()
    handlers.get('turn_end')?.(event, ctx)
    handlers.get('turn_end')?.(event, ctx)
  }
  turn(0)
  turn(1)
  turn(2, [], () => {
    continuation.handoffId = 'second'
    for (let i = 0; i < 3; i++)
      assert.equal(reject('late-' + i).stop, false, '旧批次迟到的拒绝不能停止新交接')
  })
  turn(3)
  turn(4)
  turn(5, [{ name: 'read', status: 'ok', id: 'script/1' }])
  turn(6, [{ name: 'read', status: 'error', id: 'script/1' }])
  turn(7)
  assert.equal(stops, 0)
  turn(8)
  assert.equal(stops, 1)
  handlers.get('turn_start')?.({ turnIndex: 9 }, ctx)
  for (const tool of ['task_workflow', 'switch_role', 'session_handoff'])
    assert.deepEqual([0, 1, 2].map(n => reject(tool + n, tool).stop), [false, false, true])
})

test('无法生成指纹的拒绝仍可触发有界停止，不污染普通拒绝的计数', () => {
  const f = fixture('.')
  const guard = createRepeatedRejectionGuard({ on() {} }, f.state)
  const malformed = {}
  malformed.self = malformed
  const reject = (toolCallId, role = malformed) =>
    guard.observe(
      {
        toolName: 'switch_role',
        toolCallId,
        role,
        code: 'WORKFLOW_TASK_BOUNDARY_REQUIRED',
      },
      f.ctx,
    )

  assert.equal(reject('one').stop, false)
  assert.equal(reject('two').stop, false)
  assert.equal(reject('valid', 'docs-commit').stop, false)
  assert.equal(reject('three').firstStop, true)
  assert.equal(reject('also-valid', 'docs-commit').stop, false)
})

test('工作流拒绝分类与有界停止使用结构化code而非提示语前缀', async () => {
  for (const [guardCode, code, prefix] of [
    ['ROLE_RECOVERY_REQUIRED', 'WORKFLOW_EXECUTION_NOT_AUTHORIZED', '[pi-init-workflow-authorization]'],
    ['WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED', 'WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED', '[pi-init-role-recovery]'],
    ['WORKFLOW_EXECUTION_NOT_AUTHORIZED', 'WORKFLOW_EXECUTION_NOT_AUTHORIZED', ''],
  ]) {
    const f = fixture('.')
    const diagnostics = []
    f.state.traceHandoff = (_ctx, event, data) => {
      if (event === 'workflow.action_rejected')
        diagnostics.push(data)
    }
    f.state.roleRecoveryPending = guardCode === 'ROLE_RECOVERY_REQUIRED'
    const guard = createRepeatedRejectionGuard({ on() { } }, f.state)
    let tool, message
    registerWorkflowTool({ registerTool(value) {
      tool = value
    } }, f.state, {
      workflowActions: { runTaskWorkflowAction() {
        assert.fail('拒绝不能执行工作流动作')
      } },
      workflowBinding: { bind() {
        assert.fail('拒绝不能绑定或推进任务')
      } },
      roleRecovery: { guardToolCall() {
        return { code: guardCode, message }
      } },
      userControl: f.control,
      observeRejection: guard.observe,
    })
    for (let i = 0; i < 3; i++) {
      message = `${i === 0 ? '' : prefix}拒绝说明版本${i}`
      const operation = tool.execute(`structured-${i}`, { action: 'retry' }, undefined, undefined, f.ctx)
      if (i < 2)
        await assert.rejects(operation, error => error.code === code && error.message === message)
      else {
        const result = await operation
        assert.equal(result.terminate, true)
        assert.equal(result.details.code, code)
        assert.equal(result.details.rejectionStopped, true)
      }
      assert.equal(diagnostics.at(-1).code, code)
    }
    assert.equal(f.state.userStopRequested, true)
    assert.equal(f.retired(), 1)
  }
})

test('真实扩展的停止输入不会产生模型消息或settled续跑', async () => {
  await withTempDirectory(async (cwd) => {
    const h = createExtensionHarness([], { cwd, trusted: true })
    assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '停止工作' }), { action: 'handled' })
    await emitExtensionEvent(h, 'agent_settled')
    assert.equal(h.sentMessages.length, 0)
    assert.equal(h.sentUserMessages.length, 0)
    await emitExtensionEvent(h, 'session_shutdown')
  })
})
async function runningHarness(cwd, { persisted = false, appendEntry, ...options } = {}) {
  await mkdir(join(cwd, '.pi'), { recursive: true })
  await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({ schemaVersion: 2, mode: 'auto', workflowMode: 'on', roleModels: {} }))
  const manager = persisted ? SessionManager.create(cwd, cwd) : undefined
  const sessionId = manager?.getSessionId() ?? 'test-session'
  const initial = createWorkflowState({ sessionId, summary: '整体生命周期与预算', tasks: [{ id: 'owned', role: 'developer-test', task: '当前任务', files: ['src'], acceptanceCriteria: ['安全处理'] }] })
  manager?.appendMessage({ role: 'user', content: '执行初始任务', timestamp: Date.now() })
  manager?.appendCustomEntry('pi-init-workflow', initial)
  const h = createExtensionHarness(manager?.getBranch() ?? [{ type: 'custom', customType: 'pi-init-workflow', data: initial }], {
    cwd,
    sessionId,
    trusted: true,
    deferSendMessagePersistence: true,
    ...options,
    appendEntry(type, data) {
      appendEntry?.(type, data)
      manager?.appendCustomEntry(type, data)
    },
  })
  h.context.sessionManager.getSessionFile = () => manager?.getSessionFile()
  await emitExtensionEvent(h, 'session_start')
  const task = h.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-task').message
  await emitExtensionEvent(h, 'agent_start')
  await emitExtensionEvent(h, 'message_start', { message: { ...task, role: 'custom', timestamp: Date.now() } })
  h.persistSentMessage(task)
  return h
}

test('活动任务停止后进入未知结果保护，继续输入不授权重放，settled不产生新派发', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await runningHarness(cwd)
    try {
      const sent = h.sentMessages.length
      await emitExtensionEvent(h, 'input', { source: 'interactive', text: '写进todo之后，停止工作' })
      const latest = () => h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
      assert.equal(latest().status, 'paused')
      assert.equal(latest().tasks[0].outcomeUnknown, true)
      assert.equal(latest().tasks[0].status, 'blocked')
      await emitExtensionEvent(h, 'agent_settled')
      await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续' })
      await emitExtensionEvent(h, 'agent_settled')
      assert.equal(h.sentMessages.length, sent)
      assert.equal(latest().tasks[0].outcomeUnknown, true)
      const todo = await readFile(join(cwd, 'TODO.md'), 'utf8')
      assert.ok(todo.includes('整体生命周期与预算'))
      assert.ok(todo.includes('结果未知'))
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})
const lastWorkflow = h => h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
const lastStop = h => h.branch.findLast(entry => entry.customType === 'pi-init-user-control').data
const command = (h, args) => h.commands.get('devflow').handler(args, h.context)
const messages = h => [h.sentMessages.length, h.sentUserMessages.length]

for (const action of ['stop', 'cancel', 'missing-auth']) {
  test(`派发等待真实职责凭据：${action}`, async () => withTempDirectory(async (cwd) => {
    const model = { provider: 'test-provider', id: 'session-default', reasoning: true }
    await mkdir(join(cwd, '.pi'))
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 3,
      roleModels: { 'developer-test': { provider: model.provider, model: model.id, thinkingLevel: 'low' } },
    }))
    const data = createWorkflowState({ sessionId: 'test-session', summary: '等待换角', tasks: [{ id: 'one', task: '验证停止', role: 'developer-test', files: ['src'], acceptanceCriteria: ['不误阻塞'] }] })
    const h = createExtensionHarness([{ type: 'custom', customType: 'pi-init-workflow', data }], { cwd, model, trusted: true })
    const waiting = Promise.withResolvers()
    const auth = Promise.withResolvers()
    h.context.modelRegistry.getApiKeyAndHeaders = () => {
      waiting.resolve()
      return auth.promise
    }
    try {
      const startup = emitExtensionEvent(h, 'session_start')
      await waiting.promise
      const { attemptId, handoffId } = lastWorkflow(h).handoff
      if (action !== 'missing-auth')
        await command(h, `workflow ${action}`)
      auth.resolve({ ok: action === 'stop' })
      await startup
      assert.equal(h.sentMessages.length, 0)
      if (action === 'cancel') {
        assert.equal(lastWorkflow(h).status, 'cancelled')
        return
      }
      if (action === 'missing-auth') {
        assert.equal(lastWorkflow(h).pauseReason, 'task-blocked')
        assert.match(lastWorkflow(h).tasks[0].blockReason, /凭据/)
        return
      }
      assert.equal(lastWorkflow(h).status, 'running')
      assert.equal(lastWorkflow(h).handoff.phase, 'waiting-role')
      await command(h, 'workflow resume')
      await command(h, 'workflow resume')
      assert.equal(h.sentMessages.length, 1)
      assert.equal(lastWorkflow(h).handoff.attemptId, attemptId)
      assert.equal(lastWorkflow(h).handoff.handoffId, handoffId)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  }))
}

for (const source of ['command', 'panel']) {
  test(`停止后通过 ${source} 取消只结束旧队列，不解除会话停止或重放`, async () => {
    await withTempDirectory(async (cwd) => {
      const h = await runningHarness(cwd, {
        mode: 'tui',
        select: (_title, items) => items[1],
        custom: (call) => {
          call.component.handleInput('a')
          call.component.handleInput('\u001b[B')
          call.component.handleInput('\u001b[B')
          call.component.handleInput('\r')
        },
      })
      try {
        const sent = messages(h)
        await writeFile(join(cwd, 'existing.txt'), '已经发生的修改')
        await command(h, 'workflow stop')
        await emitExtensionEvent(h, 'agent_settled')
        const stopped = lastStop(h)
        const blocked = lastWorkflow(h).tasks[0]
        assert.equal(blocked.outcomeUnknown, true)
        await command(h, source === 'command' ? 'workflow cancel' : 'workflow status')
        const cancelled = lastWorkflow(h)
        assert.equal(cancelled.status, 'cancelled')
        assert.deepEqual(cancelled.tasks[0], blocked)
        assert.equal(lastStop(h), stopped)

        await command(h, 'workflow resume')
        await command(h, 'workflow retry owned --confirm-unknown-outcome')
        assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续' }), { action: 'handled' })
        await emitExtensionEvent(h, 'agent_settled')
        assert.equal(lastStop(h), stopped)
        assert.equal(lastWorkflow(h), cancelled)
        assert.deepEqual(messages(h), sent)
        assert.equal(await readFile(join(cwd, 'existing.txt'), 'utf8'), '已经发生的修改')
      }
      finally {
        await emitExtensionEvent(h, 'session_shutdown')
      }
    })
  })
}

const selectNewTask = call => call.component.handleInput('\r')

for (const failure of ['rejected', 'pi-init-workflow', 'pi-init-user-control', 'success']) {
  test(`停止后的命令重试先提交业务再解停：${failure}`, async () => {
    await withTempDirectory(async (cwd) => {
      const writes = []
      let watch = false
      const h = await runningHarness(cwd, {
        appendEntry(type) {
          if (!watch || !['pi-init-workflow', 'pi-init-user-control'].includes(type))
            return
          writes.push(type)
          if (failure === type)
            throw new Error('记录写入失败')
        },
      })
      try {
        await command(h, 'workflow stop')
        await emitExtensionEvent(h, 'agent_settled')
        const before = lastWorkflow(h)
        const sent = messages(h)
        watch = true
        if (failure === 'rejected') {
          for (const args of ['workflow retry missing', 'workflow resume', 'workflow retry owned'])
            await command(h, args)
          assert.deepEqual(writes, [])
        }
        else {
          await command(h, 'workflow retry owned --confirm-unknown-outcome')
          assert.equal(writes[0], 'pi-init-workflow')
        }
        if (failure === 'success') {
          assert.equal(lastStop(h).stopped, false)
          assert.equal(h.sentMessages.length, sent[0] + 1)
          return
        }
        assert.equal(lastStop(h).stopped, true)
        assert.deepEqual(messages(h), sent)
        if (failure === 'pi-init-user-control') {
          assert.equal(lastWorkflow(h).tasks[0].status, 'pending')
          assert.ok(h.notifications.some(({ message }) => message.includes('工作流已保存')))
        }
        else {
          assert.deepEqual(lastWorkflow(h), before)
        }
      }
      finally {
        await emitExtensionEvent(h, 'session_shutdown')
      }
    })
  })
}

async function stopAndCancel(h) {
  await command(h, 'workflow stop')
  await emitExtensionEvent(h, 'agent_settled')
  await command(h, 'workflow cancel')
  assert.equal(lastWorkflow(h).status, 'cancelled')
  assert.equal(lastStop(h).stopped, true)
}

test('终态面板确认仅持久化解除暂停；新输入走原有职责检查，旧队列不恢复', async () => {
  await withTempDirectory(async (cwd) => {
    let confirm = false
    const h = await runningHarness(cwd, {
      persisted: true,
      mode: 'tui',
      custom: selectNewTask,
      select: (_title, items) => items[confirm ? 1 : 0],
    })
    try {
      await stopAndCancel(h)
      const cancelled = structuredClone(lastWorkflow(h))
      const stopped = lastStop(h)
      const sent = messages(h)
      const aborts = h.aborts.length
      await command(h, 'workflow new-task') // Only the confirmed panel request is an entry point.
      await command(h, 'workflow status')
      assert.equal(lastStop(h), stopped)

      confirm = true
      await command(h, 'workflow status')
      await emitExtensionEvent(h, 'agent_settled')
      assert.deepEqual(lastStop(h), { ...stopped, stopped: false, reason: 'explicit-new-task' })
      assert.deepEqual(messages(h), sent)
      assert.deepEqual(lastWorkflow(h), cancelled)
      assert.equal(h.aborts.length, aborts)

      assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '核对另一份独立报告' }), { action: 'continue' })
      await emitExtensionEvent(h, 'agent_start')
      const role = h.tools.find(tool => tool.name === 'switch_role')
      const switched = await role.execute('check-role', { role: 'developer-test' }, undefined, undefined, h.context)
      assert.equal(switched.details.role, 'developer-test')
      assert.equal(await emitExtensionEvent(h, 'tool_call', { toolName: 'bash', toolCallId: 'new-input', input: { command: 'not executed' } }), undefined)
      await emitExtensionEvent(h, 'agent_settled')
      assert.equal(h.aborts.length, aborts)
      assert.deepEqual(lastWorkflow(h), cancelled)
      assert.deepEqual(messages(h), sent)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

for (const release of [false, true]) {
  test(`重载保留终态会话的${release ? '已解除' : '暂停'}记录，职责恢复仍独立生效`, async () => {
    await withTempDirectory(async (cwd) => {
      const h = await runningHarness(cwd, { persisted: true, mode: 'tui', select: (_title, items) => items[1], custom: selectNewTask })
      await stopAndCancel(h)
      if (release)
        await command(h, 'workflow status')
      assert.equal(lastStop(h).stopped, !release)
      await emitExtensionEvent(h, 'session_shutdown')

      const manager = SessionManager.open(h.context.sessionManager.getSessionFile(), cwd)
      const reopened = createExtensionHarness(manager.getBranch(), {
        cwd,
        sessionId: manager.getSessionId(),
        trusted: true,
        mode: 'tui',
        select: (_title, items) => items[1],
        custom: selectNewTask,
        appendEntry: (type, data) => manager.appendCustomEntry(type, data),
      })
      reopened.context.sessionManager.getSessionFile = () => manager.getSessionFile()
      try {
        await emitExtensionEvent(reopened, 'session_start', { reason: 'reload' })
        const stop = lastStop(reopened)
        assert.equal(stop.stopped, !release)
        await command(reopened, 'workflow status')
        assert.equal(lastStop(reopened), stop)
        assert.deepEqual(await emitExtensionEvent(reopened, 'input', { source: 'interactive', text: '继续' }), { action: release ? 'continue' : 'handled' })
        const tool = await emitExtensionEvent(reopened, 'tool_call', { toolName: 'bash', toolCallId: 'after-reload', input: { command: 'not executed' } })
        assert.match(tool.reason, /职责尚未重新确认/)
        assert.deepEqual(lastWorkflow(reopened), JSON.parse(JSON.stringify(lastWorkflow(h))))
        assert.deepEqual(messages(reopened), [0, 0])
      }
      finally {
        await emitExtensionEvent(reopened, 'session_shutdown')
      }
    })
  })
}

for (const failure of ['再次停止', '写入失败', '职责待确认', '交接待确认', '宿主有待处理消息', '会话不落盘']) {
  test(`确认新任务时${failure}，保持暂停且不调度`, async () => {
    await withTempDirectory(async (cwd) => {
      const h = await runningHarness(cwd, {
        persisted: failure !== '会话不落盘',
        mode: 'tui',
        custom: selectNewTask,
        appendEntry(type, data) {
          if (failure === '写入失败' && type === 'pi-init-user-control' && !data.stopped)
            throw new Error('disk full')
        },
        async select(_title, items) {
          if (failure === '再次停止')
            await command(h, 'workflow stop')
          if (failure === '职责待确认')
            await emitExtensionEvent(h, 'session_compact', { reason: 'manual' })
          if (failure === '交接待确认')
            h.branch.push({ type: 'custom', customType: SESSION_HANDOFF_ENTRY, data: {
              version: 1,
              kind: 'outgoing',
              phase: 'prepared',
              sourceSessionId: h.context.sessionManager.getSessionId(),
              workflowId: lastWorkflow(h).workflowId,
            } })
          if (failure === '宿主有待处理消息')
            h.context.hasPendingMessages = () => true
          return items[1]
        },
      })
      try {
        await stopAndCancel(h)
        const sent = messages(h)
        const cancelled = structuredClone(lastWorkflow(h))
        await command(h, 'workflow status')
        assert.equal(h.selectCalls.length, 1)
        assert.equal(lastStop(h).stopped, true)
        assert.equal(h.branch.some(entry => entry.customType === 'pi-init-user-control' && !entry.data.stopped), false)
        if (failure === '写入失败')
          assert.match(h.notifications.at(-1).message, /disk full/)
        await emitExtensionEvent(h, 'agent_settled')
        assert.deepEqual(lastWorkflow(h), cancelled)
        assert.deepEqual(messages(h), sent)
      }
      finally {
        await emitExtensionEvent(h, 'session_shutdown')
      }
    })
  })
}

test('连续角色拒绝只结束重复回合，普通读取不绕过保护，未派发新角色或重试任务', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await runningHarness(cwd)
    try {
      const sent = h.sentMessages.length
      const tool = h.tools.find(tool => tool.name === 'switch_role')
      for (let i = 0; i < 3; i++) {
        const result = await tool.execute('denied-' + i, { role: 'docs-commit' }, undefined, undefined, h.context)
        assert.equal(result.details.code, 'WORKFLOW_TASK_BOUNDARY_REQUIRED')
        assert.equal(result.terminate === true, i === 2)
        await emitExtensionEvent(h, 'tool_result', { toolName: 'read', toolCallId: 'read-' + i, input: { path: 'src/example.ts' }, content: [] })
      }
      await emitExtensionEvent(h, 'agent_settled')
      assert.equal(h.sentMessages.length, sent)
      assert.ok(h.aborts.length > 0)
      assert.equal(h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data.pauseReason, 'handoff-outcome-unknown')
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})
test('恢复门在tool_call前置拒绝时也有界停止，不能依赖execute钩子才能发现循环', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await runningHarness(cwd)
    try {
      await emitExtensionEvent(h, 'session_compact', { reason: 'manual' })
      for (let i = 0; i < 3; i++) assert.equal((await emitExtensionEvent(h, 'tool_call', { toolName: 'bash', toolCallId: 'guard-' + i, input: { command: 'not executed' } })).block, true)
      assert.ok(h.aborts.length > 0)
      assert.ok(h.branch.some(entry => entry.customType === 'pi-init-user-control' && entry.data.stopped))
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

async function reviewHarness(cwd) {
  await mkdir(join(cwd, '.pi'), { recursive: true })
  await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
    schemaVersion: 2,
    workflowMode: 'on',
    roleModels: {
      'architect': { provider: 'test-provider', model: 'session-default', thinkingLevel: 'max' },
      'developer-test': { provider: 'test-provider', model: 'session-default', thinkingLevel: 'high' },
    },
  }))
  const review = createWorkflowState({ sessionId: 'test-session', summary: '文章规划', reviewRequired: true, tasks: [{ id: 'first', role: 'developer-test', task: '验证文章链路', files: ['src'], acceptanceCriteria: ['可以读取已发布文章'] }] })
  return createExtensionHarness([{ id: 'review-plan', type: 'custom', customType: 'pi-init-workflow', data: review }], {
    cwd,
    trusted: true,
    deferSendMessagePersistence: true,
    model: { provider: 'test-provider', id: 'session-default', reasoning: true, thinkingLevelMap: { max: 'max' } },
  })
}

test('架构审阅无当前任务时，交替撞同一门禁只结束本轮，仍可由用户批准原计划', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await reviewHarness(cwd)
    const latest = () => h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
    const call = (toolName, toolCallId, input) => emitExtensionEvent(h, 'tool_call', { toolName, toolCallId, input })
    try {
      await emitExtensionEvent(h, 'session_start')
      await emitExtensionEvent(h, 'agent_start')
      const before = structuredClone(latest())
      assert.equal(before.currentTaskId, undefined)
      const denied = [
        ['fffind', { pattern: 'astro.config' }],
        ['graph_locate', { query: 'article publication' }],
        ['fffind', { pattern: 'package.json' }],
      ]
      for (const [i, [toolName, input]] of denied.entries()) {
        assert.equal((await call(toolName, `denied-${i}`, input)).block, true)
        assert.equal(h.aborts.length, i === 2 ? 1 : 0)
        if (i === 0) {
          assert.equal(await call('read', 'read-before-stop', { path: 'package.json' }), undefined)
          assert.equal((await call(toolName, `denied-${i}`, input)).block, true)
        }
      }
      await emitExtensionEvent(h, 'agent_settled')
      assert.deepEqual(latest(), before)
      assert.equal(h.branch.some(entry => entry.customType === 'pi-init-user-control'), false)
      assert.equal(h.sentMessages.length, 0)

      await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续' })
      await emitExtensionEvent(h, 'agent_start')
      assert.equal((await call('fffind', 'new-turn', { pattern: 'astro.config' })).block, true)
      assert.equal(h.aborts.length, 1)
      await emitExtensionEvent(h, 'agent_settled')
      assert.deepEqual(latest(), before)
      assert.equal(h.sentMessages.length, 0)

      await h.commands.get('devflow').handler('workflow resume', h.context)
      assert.equal(latest().status, 'running')
      assert.equal(latest().currentTaskId, 'first')
      assert.equal(h.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('待审计划重复读取同一原生结果只结束本轮，仍待用户审批', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await reviewHarness(cwd)
    const path = join(cwd, 'package.json')
    const latest = () => h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
    const tool = createReadTool(cwd)
    async function read(i, input) {
      const toolCallId = `review-read-${i}`
      h.branch.push({ id: `assistant-${i}`, type: 'message', message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: toolCallId, name: 'read', arguments: input }],
      } })
      assert.equal(await emitExtensionEvent(h, 'tool_call', { toolName: 'read', toolCallId, input }), undefined)
      const result = await tool.execute(toolCallId, input, undefined)
      return emitToolResult(h, { ...result, toolName: 'read', toolCallId, input, isError: false })
    }
    try {
      await writeFile(path, '{\n  "name": "review-fixture"\n}\n')
      await emitExtensionEvent(h, 'session_start')
      await emitExtensionEvent(h, 'agent_start')
      const before = structuredClone(latest())
      assert.equal(before.currentTaskId, undefined)
      for (let i = 0; i <= 6; i++) {
        const result = await read(i, { path: i % 2 ? path : 'package.json', ...(i % 2 ? { offset: 1 } : {}), limit: 100 + i })
        assert.equal(result?.content.some(block => block.type === 'text' && block.text.includes('WORKFLOW_REPEATED_READ')) ?? false, i === 3)
        assert.equal(h.aborts.length, i === 6 ? 1 : 0)
      }
      await emitExtensionEvent(h, 'agent_settled')
      assert.deepEqual(latest(), before)
      assert.equal(h.entries.some(entry => entry.type === 'pi-init-user-control'), false)
      assert.equal(h.sentMessages.length, 0)

      await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续' })
      await emitExtensionEvent(h, 'agent_start')
      await read('new-turn', { path: 'package.json' })
      assert.equal(h.aborts.length, 1)
      await emitExtensionEvent(h, 'agent_settled')
      assert.deepEqual(latest(), before)

      await h.commands.get('devflow').handler('workflow resume', h.context)
      assert.equal(latest().status, 'running')
      assert.equal(latest().currentTaskId, 'first')
      assert.equal(h.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('完整工具组不触发主动压缩，原生压缩后保留任务并重新确认职责', async () => {
  await withTempDirectory(async (cwd) => {
    const h = await runningHarness(cwd)
    try {
      h.context.model = { ...h.context.model, contextWindow: 100000, maxTokens: 1000 }
      h.context.getContextUsage = () => ({ tokens: 96000, contextWindow: 100000, percent: 96 })
      h.context.hasPendingMessages = () => false
      let callbacks
      h.context.compact = (options) => {
        callbacks = options
      }
      const latest = () => h.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
      const before = structuredClone(latest())
      const sent = h.sentMessages.length
      await emitExtensionEvent(h, 'turn_end', { outcome: 'completed', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'complete-read', name: 'read', arguments: { path: 'src' } }] }, toolResults: [{ role: 'toolResult', toolCallId: 'complete-read', toolName: 'read', content: [] }], toolResultEntryIds: ['result-entry'] })
      assert.equal(callbacks, undefined)
      assert.equal(h.sentMessages.length, sent)
      assert.deepEqual(latest(), before)
      await h.completeCompaction({ reason: 'threshold' })
      assert.equal(h.sentMessages.length, sent)
      assert.deepEqual(latest(), before)
      const denied = await emitExtensionEvent(h, 'tool_call', { toolName: 'bash', toolCallId: 'after-native-compaction', input: { command: 'true' } })
      assert.equal(denied.block, true)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('否定保存不会停止或写入，单独明确停止仍生效但不保存TODO', async () => {
  for (const text of ['不要保存到TODO.md', '不用输出到todo', '别把任务写进TODO', '不需要把进度保存到TODO']) assert.equal(parseWorkflowControlInput(text), undefined, text)
  assert.deepEqual(parseWorkflowControlInput('不要保存到TODO.md，停止工作'), { stop: true, saveTodo: false })
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    await writeFile(join(cwd, 'TODO.md'), 'unchanged')
    assert.equal(await f.control.input({ source: 'interactive', text: '不要保存到TODO.md' }, f.ctx), undefined)
    assert.equal(f.state.userStopRequested, false)
    assert.equal(f.retired(), 0)
    assert.equal(await readFile(join(cwd, 'TODO.md'), 'utf8'), 'unchanged')
  })
})

test('stop, continue and restore keep the workflow stop timer in line with the stop state', async () => {
  await withTempDirectory(async (cwd) => {
    const f = fixture(cwd)
    const calls = []
    const control = createWorkflowUserControl(f.pi, f.state, { retire() {}, stopTimer: (_ctx, stopped) => calls.push(stopped) })
    control.suspend(f.ctx, 'user-stop')
    assert.deepEqual(calls, [true])
    assert.equal(control.resume(f.ctx), true)
    assert.deepEqual(calls, [true, false])
    control.suspend(f.ctx, 'user-stop')
    control.restore(f.ctx)
    assert.deepEqual(calls, [true, false, true, true])
  })
})

test('暂停态自然语言恢复经轻量分类器解除暂停，提问保持暂停，快路径与显式问答不调模型', async () => {
  await withTempDirectory(async (cwd) => {
    const replies = []
    const calls = []
    const h = await runningHarness(cwd, {
      availableModels: [{ provider: 'test-provider', id: 'session-default', reasoning: true, thinkingLevelMap: { max: 'max' } }],
      streamSimple(model, context, options) {
        calls.push({ model, context, options })
        assert.ok(replies.length > 0, '未预期的恢复意图分类调用')
        return { result: async () => replies.shift() }
      },
    })
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 2,
      mode: 'auto',
      workflowMode: 'on',
      roleModels: {
        architect: { provider: 'test-provider', id: 'session-default', model: 'session-default', thinkingLevel: 'max' },
      },
    }))
    try {
      // Simulate clean provider quota hold (before_provider_request -> error -> settled)
      const holdProvider = async () => {
        await emitExtensionEvent(h, 'before_provider_request', {})
        await emitExtensionEvent(h, 'message_end', {
          message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'The usage limit has been reached', timestamp: Date.now(), provider: 'test-provider', model: 'session-default' },
        })
        await emitExtensionEvent(h, 'agent_end')
        await emitExtensionEvent(h, 'agent_settled', { aborted: false })
        assert.equal(lastStop(h).stopped, true)
      }

      await holdProvider()
      // 1. Explicit question prefix bypasses classifier and stays paused
      const explicit = await emitExtensionEvent(h, 'input', { source: 'interactive', text: '问答：刚才改到哪了' })
      assert.equal(explicit.action, 'transform')
      assert.equal(explicit.text, '刚才改到哪了')
      assert.equal(calls.length, 0)
      assert.equal(lastStop(h).stopped, true)

      // 2. Natural-language question classified as resume=false stays paused
      replies.push({ stopReason: 'stop', content: [{ type: 'text', text: '{"resume":false}' }] })
      assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '刚才改到哪了？' }), { action: 'continue' })
      assert.equal(calls.length, 1)
      assert.equal(lastStop(h).stopped, true)
      assert.equal((await emitExtensionEvent(h, 'tool_call', { toolName: 'bash', toolCallId: 'still-paused', input: {} })).block, true)

      // 3. Natural-language resume ("继续完成") classified as resume=true lifts pause without triggering a second classifier call
      replies.push({ stopReason: 'stop', content: [{ type: 'text', text: '{"resume":true}' }] })
      assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续完成' }), { action: 'continue' })
      assert.equal(calls.length, 2)
      assert.equal(lastStop(h).stopped, false)
      assert.equal(await emitExtensionEvent(h, 'tool_call', { toolName: 'bash', toolCallId: 'resumed', input: {} }), undefined)

      // 4. Fast-path "继续" bypasses classifier completely
      await emitExtensionEvent(h, 'agent_start')
      await holdProvider()
      assert.deepEqual(await emitExtensionEvent(h, 'input', { source: 'interactive', text: '继续' }), { action: 'continue' })
      assert.equal(calls.length, 2)
      assert.equal(lastStop(h).stopped, false)
    }
    finally {
      await emitExtensionEvent(h, 'session_shutdown')
    }
  })
})

test('暂停态恢复分类失败时在交互模式下弹窗确认兜底，确认期间状态变化拒绝解除', async () => {
  for (const decision of ['confirm', 'cancel', 'stale']) {
    await withTempDirectory(async (cwd) => {
      let confirmCount = 0
      let h
      h = await runningHarness(cwd, {
        availableModels: [{ provider: 'test-provider', id: 'session-default', reasoning: true, thinkingLevelMap: { max: 'max' } }],
        streamSimple() {
          return { result: async () => ({ stopReason: 'error', content: [], errorMessage: 'The usage limit has been reached' }) }
        },
        async confirm() {
          confirmCount++
          if (decision === 'stale')
            await emitExtensionEvent(h, 'input', { source: 'interactive', text: '停止工作' })
          return decision !== 'cancel'
        },
      })
      await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
        schemaVersion: 2,
        mode: 'auto',
        workflowMode: 'on',
        roleModels: {
          architect: { provider: 'test-provider', model: 'session-default', thinkingLevel: 'max' },
        },
      }))
      try {
        await emitExtensionEvent(h, 'before_provider_request', {})
        await emitExtensionEvent(h, 'message_end', {
          message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'The usage limit has been reached', timestamp: Date.now(), provider: 'test-provider', model: 'session-default' },
        })
        await emitExtensionEvent(h, 'agent_end')
        await emitExtensionEvent(h, 'agent_settled', { aborted: false })
        assert.equal(lastStop(h).stopped, true)

        const res = await emitExtensionEvent(h, 'input', { source: 'interactive', text: '额度好了接着弄' })
        assert.equal(confirmCount, 1, decision)
        if (decision === 'confirm') {
          assert.deepEqual(res, { action: 'continue' })
          assert.equal(lastStop(h).stopped, false)
        }
        else if (decision === 'cancel') {
          assert.deepEqual(res, { action: 'continue' })
          assert.equal(lastStop(h).stopped, true)
        }
        else {
          assert.deepEqual(res, { action: 'handled' })
          assert.equal(lastStop(h).stopped, true)
        }
      }
      finally {
        await emitExtensionEvent(h, 'session_shutdown')
      }
    })
  }
})
