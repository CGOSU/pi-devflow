import assert from 'node:assert/strict'
import test from 'node:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { registerObservations } from '../extensions/observations.ts'
import { OBSERVATION_ENTRY, observationRecord, originalText } from '../extensions/session/observation-archive.ts'
import { writeObservation } from '../extensions/session/observation-files.ts'
import { observationUsage, registerObservationUsage } from '../extensions/session/observation-usage.ts'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { withTempDirectory } from './support/temp-directory.js'

const text = 'head\n' + '中'.repeat(3000) + '\nMIDDLE\n' + 'x'.repeat(8800) + 'tail'
const content = value => [{ type: 'text', text: value }]

function fixture(dir) {
  const state = createExtensionRuntimeState()
  const events = new Map()
  const tools = new Map()
  const renderers = new Map()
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
    registerEntryRenderer: (type, render) => renderers.set(type, render),
    on: (name, fn) => events.set(name, fn),
    appendEntry: (customType, data) => branch.push({ type: 'custom', id: 'ref-' + branch.length, customType, data }),
  }
  const { willPreviewRead } = registerObservations(pi, state)
  registerObservationUsage(pi)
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
  const render = entry => renderers.get(OBSERVATION_ENTRY)(entry, {}, { fg: (_color, text) => text })
  const direct = (callId, params = { action: 'list' }) => tools.get(DIRECT_OBSERVATION).execute(callId, params, undefined, undefined, ctx)
  return { branch, ctx, state, pi, start, finish, project, query, direct, emit, render, willPreviewRead }
}

function withoutScripts(h) {
  const standalone = h.pi.getAllTools().filter(tool => tool.name !== 'codemode' && !OBSERVATION_TOOLS.includes(tool.name))
  h.pi.getAllTools = () => standalone
  h.pi.getActiveTools = () => ['read', 'bash', DIRECT_OBSERVATION]
  return standalone.find(tool => tool.name === DIRECT_OBSERVATION)
}

const edge = 'x'.repeat(1536)
const source = [edge, 'y'.repeat(6000), 'FAIL test', 'exit_code: 2', edge].join('\n')
const excerpt = [edge, '…', 'FAIL test', 'exit_code: 2', '…', edge].join('\n')

function legacyPreview({ id, tool, direct }) {
  return [
    `[DevFlow 已精简 ${tool}，原文 ${Buffer.byteLength(source)} 字节，归档 ${id}]`,
    direct
      ? `无脚本时直接调用 devflow_obs，传入 {"action":"recall","id":"${id}","offset":0} 或 {"action":"search","id":"${id}","query":"关键词"}`
      : `tools.devflow_obs_recall({id:"${id}",offset:0}) 或 tools.devflow_obs_search({id:"${id}",query:"关键词"})`,
    excerpt,
  ].join('\n')
}

test('新预览只写一次归档 ID，重开时按各自版本保留新旧提示、首尾和诊断', async () => {
  for (const direct of [false, true]) {
    const h = fixture()
    if (direct)
      withoutScripts(h)
    const tool = direct ? 'read' : 'codemode'
    h.start(tool, 'r')
    const message = await h.finish(tool, 'r', { content: content(source) })
    const preview = h.project([message])[0].content[0].text
    const restored = fixture()
    restored.branch.push(...structuredClone(h.branch))
    const record = restored.branch.find(entry => entry.customType === OBSERVATION_ENTRY).data
    assert.equal(preview.split(record.id).length, 2)
    if (!direct)
      assert.ok(preview.includes(`\nconst id="${record.id}"\n`))
    assert.ok(preview.endsWith('\n' + excerpt))
    assert.equal(record.previewBytes, Buffer.byteLength(preview))
    assert.match(preview, direct ? /直接调用 devflow_obs.*id.*recall.*offset.*search.*query/ : /tools\.devflow_obs_recall.*id.*offset.*tools\.devflow_obs_search.*id.*query/)
    assert.equal(restored.project([message])[0].content[0].text, preview)
    if (!direct) {
      assert.match(preview, /offset:1536,end:\d+/)
      record.previewVersion = 2
      const previous = fixture()
      previous.branch.push(...structuredClone(restored.branch))
      assert.equal(previous.project([message])[0].content[0].text, preview.replace(/offset:1536,end:\d+/, 'offset:0'))
    }

    const legacy = fixture()
    delete record.previewVersion
    legacy.branch.push(...structuredClone(restored.branch))
    assert.equal(legacy.project([message])[0].content[0].text, legacyPreview(record))
  }
})

test('旧架构脚本归档可凭原预览回查，变更预览仍拒绝', () => withTempDirectory(async (dir) => {
  const h = fixture(dir)
  const record = observationRecord({ scope: 'role', root: 'a', call: 'a', tool: 'architect_codemode' }, source, 'file')
  delete record.previewVersion
  await writeObservation(h.ctx, record.id, source)
  const result = { content: content(legacyPreview(record)), isError: false }
  assert.equal(await originalText(h.ctx, { record, result }), source)
  result.content[0].text += '!'
  await assert.rejects(originalText(h.ctx, { record, result }), /归档预览已变更/)
}))

test('普通读取超过 6 KiB 才精简，架构师直接读取保持 8 KiB，历史预览不随职责变化', async () => {
  const h = fixture()
  withoutScripts(h)
  const middle = '中'.repeat(2048) + 'a'
  const originals = [await h.finish('read', 'unmarked', { content: content(middle) })]
  const previews = [...originals]
  for (const [role, bytes, expected] of [
    ['developer-test', 6144, false],
    ['developer-test', 6145, true],
    ['architect', 6145, false],
    ['architect', 8192, false],
    ['architect', 8193, true],
    ['docs-commit', 8192, true],
  ]) {
    h.state.activeRole = { role, provider: 'local', model: 'model', thinkingLevel: 'high' }
    const id = role + bytes
    const body = bytes === 6145 ? middle : 'a'.repeat(bytes)
    h.start('read', id)
    assert.equal(h.willPreviewRead(id, body), expected, id)
    originals.push(await h.finish('read', id, { content: content(body) }))
    const view = h.project(originals)
    assert.deepEqual(view.slice(0, -1), previews)
    assert.equal(view.at(-1).content[0].text.includes('已精简 read'), expected, id)
    previews.push(view.at(-1))
  }
  h.branch.splice(0, h.branch.length, ...structuredClone(h.branch))
  assert.deepEqual(h.project(originals), previews)
  assert.equal(observationUsage(h.ctx).count, 3)

  // An identical new receipt with a reused call ID must not mark the old one.
  h.start('read', 'unmarked')
  const repeat = await h.finish('read', 'unmarked', { content: content(middle) })
  assert.deepEqual(h.project([...originals, repeat]), [...previews, repeat])
})

test('脚本实际查询归档时，混合结果保留原文，仅提及工具名不影响精简', async () => {
  const h = fixture()
  for (const name of [...OBSERVATION_TOOLS, 'obs_recall']) {
    h.start('codemode', name)
    h.emit('tool_call', { toolName: name, toolCallId: name + '/1', parentToolCallId: name })
    h.emit('tool_call', { toolName: 'read', toolCallId: name + '/2', parentToolCallId: name })
    const message = await h.finish('codemode', name)
    assert.deepEqual(h.project([message]), [message])
  }
  assert.equal(h.branch.some(e => e.customType === OBSERVATION_ENTRY), false)
  h.start('codemode', 'new', { code: 'text("devflow_obs_recall")' })
  const message = await h.finish('codemode', 'new', { content: content('a'.repeat(6145)) })
  assert.match(h.project([message])[0].content[0].text, /已精简 codemode/)
})

test('无脚本工具时可直接回查旧归档，历史提示不改写，回查结果不再精简', async () => {
  const h = fixture()
  h.start('read', 'old')
  const original = await h.finish('read', 'old')
  const historical = h.project([original])
  assert.match(historical[0].content[0].text, /tools\.devflow_obs_recall/)
  withoutScripts(h)
  h.branch.splice(0, h.branch.length, ...structuredClone(h.branch))
  assert.deepEqual(h.project([original]), historical)
  const { id } = h.branch.find(entry => entry.type === 'custom').data
  h.start(DIRECT_OBSERVATION, 'lookup')
  assert.equal((await h.direct('lookup', { action: 'recall', id })).structuredContent.text.startsWith('head'), true)
  const raw = await h.finish(DIRECT_OBSERVATION, 'lookup')
  assert.deepEqual(h.project([raw]), [raw])
  h.start('bash', 'new')
  const next = await h.finish('bash', 'new')
  assert.match(h.project([next])[0].content[0].text, /直接调用 devflow_obs/)
  assert.equal(observationUsage(h.ctx).count, 2)
  h.start(DIRECT_OBSERVATION, 'list')
  assert.deepEqual((await h.direct('list')).structuredContent.items.map(item => item.tool), ['bash', 'read'])
})

test('直接回查只接受真实的一次顶层调用，异步读取后重新核对权限和分支', async () => {
  const h = fixture()
  withoutScripts(h)
  h.start('read', 'one')
  await h.finish('read', 'one')
  const { id } = h.branch.find(entry => entry.type === 'custom').data
  const params = { action: 'recall', id }
  assert.equal((await h.direct('absent')).isError, true)
  const nested = { toolName: DIRECT_OBSERVATION, input: params, toolCallId: 'child', parentToolCallId: 'one' }
  assert.equal(h.emit('tool_call', nested)?.block, true)
  assert.equal((await h.direct('child', params)).isError, true)
  h.start(DIRECT_OBSERVATION, 'ok', params)
  assert.ok((await h.direct('ok', params)).structuredContent.text)
  assert.equal((await h.direct('ok', params)).isError, true)
  h.start(DIRECT_OBSERVATION, 'pending', params)
  const pending = h.direct('pending', params)
  h.state.roleTransitionGeneration++
  assert.equal((await pending).isError, true)
  h.start(DIRECT_OBSERVATION, 'edited', params)
  h.branch.push({ type: 'context_edit', targetId: 'result-one' })
  assert.equal((await h.direct('edited', params)).isError, true)
  h.branch.pop()
  h.ctx.sessionManager.getSessionId = () => 'fork'
  h.start(DIRECT_OBSERVATION, 'fork', params)
  assert.equal((await h.direct('fork', params)).isError, true)
})

test('直接入口被替换、暂停或恢复中保留全文并拒绝回查', async () => {
  for (const change of [
    (_h, tool) => {
      tool.sourceInfo.path = '/other/index.ts'
    },
    (_h, tool) => {
      tool.exposure = 'direct'
    },
    (_h, tool) => {
      tool.namespace = { name: 'external' }
    },
    (h) => {
      h.ctx.isProjectTrusted = () => false
    },
    (h) => {
      h.state.userStopRequested = true
    },
    (h) => {
      h.state.roleRecoveryPending = true
    },
    (h) => {
      h.state.workflowState = { sessionId: 'current', status: 'paused' }
    },
  ]) {
    const h = fixture()
    const tool = withoutScripts(h)
    h.start('read', 'r')
    change(h, tool)
    const result = await h.finish('read', 'r')
    assert.deepEqual(h.project([result]), [result])
    const call = { toolName: DIRECT_OBSERVATION, toolCallId: 'list', input: { action: 'list' } }
    assert.equal(h.emit('tool_call', call)?.block, true)
    assert.equal((await h.direct('list')).isError, true)
  }
})

test('精简估算仅在工具行展示，重复投影、渲染和分支切换不增加计数', async () => {
  const h = fixture()
  const empty = { count: 0, nested: 0, original: 0, preview: 0, saved: 0 }
  h.start('read', 'one')
  const message = await h.finish('read', 'one')
  const entry = h.branch.find(item => item.customType === OBSERVATION_ENTRY)
  const stored = structuredClone(h.branch)
  const preview = h.project([message])[0]
  const original = Math.ceil(Buffer.byteLength(text) / 4)
  const projected = Math.ceil(Buffer.byteLength(preview.content[0].text) / 4)
  const expected = { count: 1, nested: 0, original, preview: projected, saved: original - projected }
  for (const width of [112, 72, 46, 30]) {
    const parts = h.render(entry).render(width)
    assert.ok(parts.every(line => visibleWidth(line) <= width))
    assert.match(parts.join(' '), /DevFlow · read.*tokens.*预计节省/)
    assert.equal(parts.join(' ').includes(expected.saved.toLocaleString('en-US')), true)
    assert.deepEqual(observationUsage(h.ctx), expected)
    assert.deepEqual(h.project([message]), [preview])
  }
  assert.deepEqual(h.branch, stored)
  assert.doesNotMatch(JSON.stringify(preview), /预计节省|previewBytes/)
  h.branch.push(structuredClone(entry))
  assert.deepEqual(observationUsage(h.ctx), expected)
  h.branch.push({ type: 'context_edit', targetId: 'result-one' })
  assert.deepEqual(observationUsage(h.ctx), empty)
  h.branch.splice(0)
  assert.deepEqual(observationUsage(h.ctx), empty)
  h.branch.push(...stored)
  assert.deepEqual(observationUsage(h.ctx), expected)
  for (const invalid of [undefined, -1, 0, Number.NaN, 1.5, '100', 8193]) {
    entry.data.previewBytes = invalid
    assert.equal(h.render(entry), undefined)
  }
  const legacy = h.branch.find(row => row.type === 'custom')
  delete legacy.data.previewBytes
  assert.deepEqual(observationUsage(h.ctx), empty)
  assert.deepEqual(h.project([message]), [preview])
})

test('Code Mode 同批嵌套归档单列，只有外层预览显示一次节省，回查不携带统计', () => withTempDirectory(async (dir) => {
  const h = fixture(dir)
  h.start('codemode', 'root')
  const calls = []
  for (const toolName of ['read', 'grep']) {
    const id = 'root/' + (calls.length + 1)
    const event = { toolName, parentToolCallId: 'root', toolCallId: id }
    h.emit('tool_call', event)
    await h.emit('tool_execution_end', { ...event, result: { content: content(text) }, isError: false })
    calls.push({ name: toolName, id, durationMs: 1, status: 'ok', arguments: {} })
  }
  const message = await h.finish('codemode', 'root', { nestedCalls: { complete: true, calls } })
  const entries = h.branch.filter(item => item.type === 'custom')
  assert.equal(entries.length, 3)
  assert.equal(h.render(entries[0]), undefined)
  assert.equal(h.render(entries[1]), undefined)
  assert.match(h.render(entries[2]).render(112).join(''), /codemode · 嵌套归档 2 项.*预计节省/)
  const original = Math.ceil(Buffer.byteLength(text) / 4)
  const preview = Math.ceil(Buffer.byteLength(h.project([message])[0].content[0].text) / 4)
  assert.deepEqual(observationUsage(h.ctx), { count: 1, nested: 2, original, preview, saved: original - preview })
  h.start('codemode', 'batch')
  const list = (await h.query('list')).structuredContent
  assert.equal(list.items.length, 3)
  assert.doesNotMatch(JSON.stringify(list), /previewBytes|nestedCount|预计节省/)
}))

test('首次模型投影精简原生脚本和状态查询，历史消息、原始证据、失败与变更类结果保持原样', async () => {
  const h = fixture()
  const originals = []
  for (const [name, options] of [
    ['codemode', { content: [...content('Script completed'), ...content(text)] }],
    ['task_workflow', { input: { action: 'status' } }],
    ['task_workflow', { input: { action: 'complete' } }],
    ['bash', { isError: true }],
    ['read', { content: [...content(text), { type: 'image' }] }],
    ['read', { content: content('x'.repeat(6144)) }],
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
