import assert from 'node:assert/strict'
import test from 'node:test'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { registerObservations } from '../extensions/observations.ts'
import { withTempDirectory } from './support/temp-directory.js'

const text = 'head\n' + '中'.repeat(3000) + '\nMIDDLE\n' + 'x'.repeat(8800) + 'tail'
const content = value => [{ type: 'text', text: value }]

function fixture(dir) {
  const state = createExtensionRuntimeState()
  const events = new Map()
  const tools = new Map()
  const branch = []
  const ctx = {
    cwd: dir,
    isProjectTrusted: () => true,
    sessionManager: { getBranch: () => branch, getSessionId: () => 'current', getSessionDir: () => dir },
    model: { provider: 'local', id: 'model' },
  }
  const pi = {
    getAllTools: () => [
      { name: 'codemode', sourceInfo: { path: 'builtin:codemode' } },
      ...[{ name: 'switch_role' }, { name: 'task_workflow' }, ...tools.values()].map(tool => ({ ...tool, sourceInfo: { path: '/devflow/index.ts' } })),
    ],
    getActiveTools: () => ['codemode', 'read'],
    getThinkingLevel: () => 'high',
    registerTool: tool => tools.set(tool.name, tool),
    on: (name, fn) => events.set(name, fn),
    appendEntry: (customType, data) => branch.push({ type: 'custom', id: 'ref-' + branch.length, customType, data }),
  }
  registerObservations(pi, state)
  const emit = (name, data) => events.get(name)(data, ctx)
  const start = (toolName, toolCallId, input = {}) => {
    branch.push({ type: 'message', id: 'owner-' + toolCallId, message: { role: 'assistant', content: [{ type: 'toolCall', name: toolName, id: toolCallId, arguments: input }] } })
    emit('tool_call', { toolName, toolCallId, input })
  }
  const finish = async (toolName, toolCallId, options = {}) => {
    const message = { role: 'toolResult', toolName, toolCallId, content: content(text), isError: false, ...options }
    await emit('tool_execution_end', { toolName, toolCallId, isError: message.isError, result: message })
    branch.push({ type: 'message', id: 'result-' + toolCallId, message })
    return message
  }
  const project = messages => emit('context_with_system', { messages })?.messages ?? messages
  let serial = 0
  const query = async (action, input = {}, parentToolCallId = 'batch') => {
    const toolName = 'devflow_obs_' + action
    const toolCallId = parentToolCallId + '/' + ++serial
    emit('tool_call', { toolName, input, toolCallId, parentToolCallId })
    return tools.get(toolName).execute(toolCallId, input, undefined, undefined, ctx)
  }
  return { branch, ctx, state, pi, start, finish, project, query, emit }
}

test('首次模型投影精简原生脚本和状态查询，历史消息、原始证据、失败与变更类结果保持原样', async () => {
  const h = fixture()
  const originals = []
  for (const [name, options] of [
    ['codemode', { content: [...content('Script completed'), ...content(text)] }],
    ['task_workflow', { input: { action: 'status' } }],
    ['task_workflow', { input: { action: 'complete' } }],
    ['bash', { isError: true }],
    ['read', { content: [...content(text), { type: 'image' }] }],
    ['read', { content: content('x'.repeat(8192)) }],
    ['codemode', { details: { calls: [{ status: 'error' }] } }],
    ['write', {}],
    ['bash', { structuredContent: { exit_code: 3 } }],
  ]) {
    const id = String(originals.length)
    h.start(name, id, options.input)
    originals.push(await h.finish(name, id, options))
  }
  const before = structuredClone(originals)
  const view = h.project(originals)
  assert.deepEqual(originals, before)
  assert.match(view[0].content[0].text, /已精简 codemode/)
  assert.match(view[1].content[0].text, /已精简 task_workflow/)
  assert.deepEqual(view.slice(2), originals.slice(2))
  assert.deepEqual(h.project([...originals, { role: 'user', content: 'next' }]).slice(0, originals.length), view)
  const replaced = { ...originals[0], content: content('redacted') }
  assert.deepEqual(h.project([replaced]), [replaced])
})

test('归档只允许本次脚本在同会话、角色、任务与有效分支中读取', async () => {
  const h = fixture()
  h.start('read', 'r')
  await h.finish('read', 'r')
  assert.equal((await h.query('list')).isError, true)
  h.start('codemode', 'batch')
  const { items } = (await h.query('list')).structuredContent
  assert.equal(items.length, 1)
  const { id } = items[0]
  const read = () => h.query('recall', { id })
  assert.equal((await read()).structuredContent.text.startsWith('head'), true)
  assert.equal((await h.query('search', { id, query: 'MIDDLE' })).structuredContent.matches[0].line, 3)
  h.ctx.sessionManager.getSessionId = () => 'fork'
  assert.equal((await read()).isError, true)
  h.ctx.sessionManager.getSessionId = () => 'current'
  h.state.activeRole = { provider: 'local', model: 'model', thinkingLevel: 'high', role: 'developer-test' }
  assert.equal((await read()).isError, true)
  h.start('codemode', 'developer')
  assert.deepEqual((await h.query('list', {}, 'developer')).structuredContent.items, [])
  h.state.activeRole = undefined
  h.state.workflowState = { sessionId: 'current', workflowId: 'workflow', currentTaskId: 'task' }
  h.start('codemode', 'task')
  assert.equal((await h.query('recall', { id }, 'task')).isError, true)
  h.state.workflowState = undefined
  h.branch.push({ type: 'context_edit', targetId: 'result-r', replacement: null })
  assert.equal((await read()).isError, true)
  h.branch.pop()
  h.state.roleRecoveryPending = true
  assert.equal((await read()).isError, true)
  h.state.roleRecoveryPending = false
  h.emit('session_tree', {})
  assert.equal((await read()).isError, true)
})

test('归档写入失败、来源未启用、不受信任或在途切换时不精简结果', async () => {
  for (const change of [
    (h) => {
      h.ctx.isProjectTrusted = () => false
    },
    (h) => {
      h.pi.getActiveTools = () => ['read']
    },
    (h) => {
      h.pi.getAllTools = () => [{ name: 'codemode', sourceInfo: { path: 'builtin:mcp' } }]
    },
    (h) => {
      const tools = h.pi.getAllTools()
      h.pi.getAllTools = () => tools.filter(tool => tool.name !== 'devflow_obs_search')
    },
    (h) => {
      const tools = h.pi.getAllTools()
      tools.find(tool => tool.name === 'devflow_obs_recall').sourceInfo.path = '/unrelated/index.ts'
      h.pi.getAllTools = () => tools
    },
    (h) => {
      h.state.roleTransitionGeneration++
    },
    (h) => {
      h.pi.appendEntry = () => {
        throw new Error('disk full')
      }
    },
  ]) {
    const h = fixture()
    h.start('read', 'r')
    change(h)
    const result = await h.finish('read', 'r')
    assert.deepEqual(h.project([result]), [result])
    assert.ok(!h.branch.some(entry => entry.type === 'custom'))
  }
})

test('嵌套归档需要成功父子回执，禁止凭脚本参数或孤立文件回查', () => withTempDirectory(async (dir) => {
  const h = fixture(dir)
  h.start('codemode', 'root')
  const child = { parentToolCallId: 'root', toolName: 'read', toolCallId: 'root/1', content: content(text), isError: false }
  h.emit('tool_call', child)
  assert.equal(await h.emit('tool_execution_end', { ...child, result: child }), undefined)
  const record = h.branch.find(entry => entry.type === 'custom').data
  assert.equal(JSON.stringify(record).includes('MIDDLE'), false)
  const result = await h.finish('codemode', 'root', { content: content('ok') })
  h.start('codemode', 'batch')
  const recall = () => h.query('recall', { id: record.id })
  assert.equal((await recall()).isError, true)
  result.nestedCalls = { complete: true, calls: [{ name: 'read', id: 'root/1', status: 'ok', arguments: {}, durationMs: 1 }] }
  assert.equal((await recall()).structuredContent.text.startsWith('head'), true)
  result.nestedCalls.calls.push({ ...result.nestedCalls.calls[0] })
  assert.equal((await recall()).isError, true)
  result.nestedCalls.calls.pop()
  result.nestedCalls.calls[0].status = 'error'
  assert.equal((await recall()).isError, true)
}))

test('历史预览只来自原回执，重复调用编号不展开旧正文且不能歧义回查', async () => {
  const h = fixture()
  h.start('read', 'r')
  const original = await h.finish('read', 'r')
  const before = h.project([original])
  const record = h.branch.find(entry => entry.type === 'custom').data
  assert.ok(!JSON.stringify(record).includes('head'))
  record.preview = 'forged'
  h.start('read', 'r')
  const second = await h.finish('read', 'r', { content: content('new ' + text) })
  assert.deepEqual(h.project([original, second])[0], before[0])
  h.start('codemode', 'batch')
  assert.equal((await h.query('recall', { id: record.id })).isError, true)
})

test('嵌套 bash 归档采用脚本收到的结构化输出，非零退出与不确定回执不归档', () => withTempDirectory(async (dir) => {
  const h = fixture(dir)
  h.start('codemode', 'root')
  const calls = []
  for (const [exit, details] of [[0, {}], [1, {}], [0, { outcomeUnknown: true }]]) {
    const call = { toolName: 'bash', toolCallId: 'root/' + (calls.length + 1), parentToolCallId: 'root' }
    h.emit('tool_call', call)
    await h.emit('tool_execution_end', {
      ...call,
      result: { content: content('formatted'), details, structuredContent: { exit_code: exit, output: text } },
      isError: false,
    })
    calls.push({ name: 'bash', id: call.toolCallId, status: 'ok', durationMs: 1, arguments: {} })
  }
  await h.finish('codemode', 'root', { content: content('summary'), nestedCalls: { complete: true, calls } })
  h.start('codemode', 'batch')
  const { items } = (await h.query('list')).structuredContent
  assert.equal(items.length, 1)
  assert.equal(items[0].tool, 'bash')
  assert.ok((await h.query('recall', { id: items[0].id })).structuredContent.text.startsWith('head'))
}))
