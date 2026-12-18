import assert from 'node:assert/strict'
import test from 'node:test'
import { createRoleToolVisibility } from '../extensions/role/role-tool-visibility.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

const script = 'architect_codemode'
const controls = ['switch_role', 'task_workflow']
const queries = ['read', 'ffgrep']
const other = ['codemode', 'bash', 'powershell', 'shell', 'browser', 'edit', 'write', 'mcp__docs__read', 'unknown']
const names = [...controls, ...queries, script, ...other]
function inventory() {
  return names.map(name => ({
    name,
    exposure: name === script || controls.includes(name) ? 'model-only' : 'direct',
    sourceInfo: name === 'ffgrep'
      ? { source: 'npm:@ff-labs/pi-fff', scope: 'user', path: '/search/index.ts' }
      : { path: controls.includes(name) || name === script ? '/devflow/index.ts' : 'builtin:' + name },
  }))
}

function fixture() {
  const state = createExtensionRuntimeState()
  const warnings = []
  const ctx = { model: { provider: 'test', id: 'model' }, isProjectTrusted: () => true, ui: { notify: message => warnings.push(message) } }
  const handlers = new Map()
  const tools = inventory()
  let reads = 0
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    getAllTools() {
      reads++
      return tools
    },
    getThinkingLevel: () => 'high',
    getActiveTools: () => assert.fail('loadout 尚在构造，此时宿主仍返回上次的活跃列表'),
    setActiveTools: () => assert.fail('展示变化不能改写用户启用列表'),
  }
  const prepare = createRoleToolVisibility(pi, state, () => state.activeRole?.role)
  const emit = name => handlers.get(name)?.({}, ctx)
  function start(role) {
    state.activeRole = role && { role, provider: 'test', model: 'model', thinkingLevel: 'high' }
    emit('before_agent_start')
  }
  function visible(active = names) {
    const loadout = { declared: active.map(name => ({ name })) }
    const hidden = prepare(loadout)?.hiddenDeclarations ?? []
    assert.equal(prepare(loadout), undefined, '同一轮多个入口共用一次计算')
    assert.ok(hidden.every(name => active.includes(name)))
    return active.filter(name => !hidden.includes(name))
  }
  return { pi, state, tools, emit, start, visible, warnings, reads: () => reads }
}

test('架构师只展示当前启用且来源获准的工具，实时响应开关和来源变化', () => {
  const f = fixture()
  f.start('architect')
  assert.deepEqual(f.visible(), [...controls, ...queries, script])
  assert.equal(f.reads(), 1)
  assert.deepEqual(f.visible([...controls, ...other]), controls)
  assert.deepEqual(f.visible([script, ...other]), [script])
  f.tools.find(tool => tool.name === 'read').sourceInfo.path = '/override/read.ts'
  f.tools.find(tool => tool.name === 'ffgrep').sourceInfo.source = 'npm:unknown'
  f.tools.find(tool => tool.name === script).sourceInfo.path = '/override/index.ts'
  assert.deepEqual(f.visible(), controls)
  f.tools.find(tool => tool.name === 'switch_role').sourceInfo.path = 'builtin:mcp'
  assert.deepEqual(f.visible(), [])
})

test('仅在对应脚本无法回查时展示顶层归档入口，尊重启用列表和架构权限', () => {
  const f = fixture()
  const local = {
    sourceInfo: { path: '/devflow/index.ts' },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }
  const direct = { ...local, name: DIRECT_OBSERVATION, exposure: 'model-only' }
  f.tools.push(direct, ...OBSERVATION_TOOLS.map(name => ({ ...local, name, exposure: 'codemode' })))
  for (const [role, entry] of [['architect', script], ['developer-test', 'codemode']]) {
    f.start(role)
    const active = [...controls, ...queries, DIRECT_OBSERVATION]
    assert.deepEqual(f.visible(active), active)
    assert.ok(!f.visible([...active, entry]).includes(DIRECT_OBSERVATION))
    assert.ok(!f.visible([...controls, ...queries]).includes(DIRECT_OBSERVATION))
    direct.sourceInfo = { path: '/override/index.ts' }
    assert.ok(!f.visible(active).includes(DIRECT_OBSERVATION))
    direct.sourceInfo = local.sourceInfo
  }
  f.start('architect')
  f.state.workflowState = { status: 'paused' }
  assert.deepEqual(f.visible([...controls, 'read', DIRECT_OBSERVATION]), [...controls, 'read'])
})

test('清单读取失败时隐藏全部未核实的入口，提示一次并在下一次构造重试', () => {
  const f = fixture()
  f.start('architect')
  const readTools = f.pi.getAllTools
  f.pi.getAllTools = () => {
    throw new Error('tool registry unavailable')
  }
  assert.deepEqual(f.visible(), [])
  assert.deepEqual(f.visible(['task_workflow', ...other]), [])
  assert.equal(f.warnings.length, 1)
  f.pi.getAllTools = readTools
  assert.deepEqual(f.visible(), [...controls, ...queries, script])
})

test('架构师暂停只显示核心读取，恢复待确认时仅保留职责和工作流入口', () => {
  const f = fixture()
  f.start('architect')
  f.state.workflowState = { status: 'paused' }
  assert.deepEqual(f.visible(), [...controls, 'read'])
  f.state.roleRecoveryPending = true
  assert.deepEqual(f.visible(), controls)
  f.state.roleRecoveryPending = false
  f.state.workflowState = undefined
  assert.deepEqual(f.visible(), [...controls, ...queries, script])
  f.state.userStopRequested = true
  assert.deepEqual(f.visible(), ['task_workflow', 'read'])
})

test('切角、会话结束或未确认时不会沿用架构师工具展示，其他职责保留 MCP', () => {
  const f = fixture()
  const normal = names.filter(name => name !== script)
  assert.deepEqual(f.visible(), normal)
  for (const role of ['developer-test', 'docs-commit', 'custom', undefined]) {
    f.start('architect')
    assert.deepEqual(f.visible(), [...controls, ...queries, script])
    f.start(role)
    assert.deepEqual(f.visible(), normal)
  }
  f.start('architect')
  f.emit('session_shutdown')
  assert.deepEqual(f.visible(), normal)
})

test('职责和工作流仅顶层可用，用户禁用架构脚本后两个入口仍应用展示钩子', () => withTempDirectory(async (cwd) => {
  const activeTools = names.filter(name => name !== script)
  const h = createExtensionHarness([], { cwd, trusted: true, allTools: inventory(), activeTools })
  const [switchRole, workflow, batch] = [...controls, script].map(name => h.tools.find(tool => tool.name === name))
  for (const tool of [switchRole, workflow, batch])
    assert.equal(tool.exposure, 'model-only', tool.name)
  assert.equal(typeof switchRole.prepareLoadout, 'function')
  assert.equal(switchRole.prepareLoadout, workflow.prepareLoadout)
  assert.equal(switchRole.prepareLoadout, batch.prepareLoadout)
  await emitExtensionEvent(h, 'session_start')
  await switchRole.execute('switch', { role: 'architect' }, undefined, undefined, h.context)
  await emitExtensionEvent(h, 'before_agent_start', { messageType: 'user', prompt: '规划', systemPromptOptions: { sections: {} } })
  const loadout = { declared: activeTools.map(name => ({ name })) }
  assert.deepEqual(workflow.prepareLoadout(loadout).hiddenDeclarations, other)
  await switchRole.execute('docs', { role: 'docs-commit' }, undefined, undefined, h.context)
  await emitExtensionEvent(h, 'before_agent_start', { messageType: 'user', prompt: '收尾', systemPromptOptions: { sections: {} } })
  assert.equal(switchRole.prepareLoadout(loadout), undefined)
  assert.deepEqual(activeTools, [...controls, ...queries, ...other])
  await emitExtensionEvent(h, 'session_shutdown')
}))
