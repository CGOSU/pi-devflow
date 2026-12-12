import assert from 'node:assert/strict'
import test from 'node:test'

import { createExtensionHarness, emitExtensionEvent, callToolCall } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'
import {
  ARCHITECT_ALLOWED_ACTIONS_TEXT,
  ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS,
} from '../extensions/role/architect-boundary.ts'

const architect = { provider: 'openai-codex', id: 'gpt-5.6-sol', reasoning: true, thinkingLevelMap: { max: 'max' } }
const developer = { provider: 'openai-codex', id: 'gpt-5.6-luna', reasoning: true, thinkingLevelMap: { max: 'max' } }

function architectHarness(options = {}) {
  return createExtensionHarness([], {
    model: architect,
    availableModels: [architect, developer],
    ...options,
  })
}

function assertArchitectBlocked(result, toolName) {
  assert.equal(result?.block, true, toolName)
}

test('architect 允许职责切换与扁平队列规划但拒绝执行动作', async () => {
  const harness = architectHarness()
  await emitExtensionEvent(harness, 'session_start')
  await harness.tools.find(tool => tool.name === 'switch_role').execute(
    'architect',
    { role: 'architect' },
    undefined,
    undefined,
    harness.context,
  )

  assert.equal(await callToolCall(harness, 'switch_role', { role: 'docs-commit' }), undefined)
  for (const action of ['plan', 'replan', 'status', 'request-replan', 'request-goal']) {
    assert.equal(await callToolCall(harness, 'task_workflow', { action }), undefined, action)
  }

  for (const action of ['complete', 'block', 'resume', 'retry', 'cancel', 'request-evidence', 'review-evidence', 'report-evidence', 'clarify', 'request-child', 'review-child', 'unknown', '']) {
    assertArchitectBlocked(await callToolCall(harness, 'task_workflow', { action }), `task_workflow:${action}`)
  }
  assertArchitectBlocked(await callToolCall(harness, 'task_workflow'), 'task_workflow:missing-action')
  assertArchitectBlocked(await callToolCall(harness, 'task_workflow', null), 'task_workflow:null-input')
})

test('architect 只允许明确的本地只读工具，对执行、MCP、协作和未知工具 fail-closed', async () => {
  const harness = architectHarness()
  await emitExtensionEvent(harness, 'session_start')
  await harness.tools.find(tool => tool.name === 'switch_role').execute(
    'architect',
    { role: 'architect' },
    undefined,
    undefined,
    harness.context,
  )

  for (const [toolName, input] of [
    ['read', { path: 'src/roles.ts' }],
    ['grep', { pattern: 'role', path: 'src' }],
    ['find', { pattern: '*.ts', path: 'src' }],
    ['ls', { path: 'src' }],
    ['ffgrep', { pattern: 'role', path: 'src/' }],
    ['fffind', { pattern: 'role', path: 'src/' }],
    ['graph_locate', { query: 'role configuration', scope: 'src' }],
    ['graph_inspect', { id: 'known-local-symbol' }],
    ['obs_recall', { id: 'known-observation' }],
  ]) {
    assert.equal(await callToolCall(harness, toolName, input), undefined, toolName)
  }

  for (const toolName of [
    'browser',
    'codemode',
    'architect_codemode',
    'file_review',
    'shell',
    'bash',
    'powershell',
    'edit',
    'write',
    'init_project',
    'mcp',
    'mcpScript',
    'mcp__penpot_execute_code',
    'direct-mcp',
    'subtask',
    'agent_message',
    'future-exploration-tool',
    'read_file',
    'mcp__read',
    'functions.read',
  ]) {
    assertArchitectBlocked(await callToolCall(harness, toolName), toolName)
  }

  assertArchitectBlocked(
    await callToolCall(harness, 'browser', { command: 'open https://example.com' }),
    'browser-command',
  )
  assertArchitectBlocked(
    await callToolCall(harness, 'codemode', { code: 'await tools.read({ path: "src/roles.ts" })' }),
    'codemode-read-wrapper',
  )
  assertArchitectBlocked(
    await callToolCall(harness, 'file_review', { action: 'complete', path: 'src/roles.ts' }),
    'review-registration',
  )
})

test('architect 本地只读白名单不绕过用户停止，恢复后才可继续规划', async () => {
  await withTempDirectory(async (cwd) => {
    const harness = architectHarness({ cwd, trusted: true })
    await emitExtensionEvent(harness, 'session_start')
    await harness.tools.find(tool => tool.name === 'switch_role').execute(
      'architect',
      { role: 'architect' },
      undefined,
      undefined,
      harness.context,
    )
    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: '停止工作' })
    assert.equal(await callToolCall(harness, 'read', { path: 'src/roles.ts' }), undefined)
    assertArchitectBlocked(await callToolCall(harness, 'task_workflow', { action: 'plan' }), 'stopped-plan')
    assertArchitectBlocked(await callToolCall(harness, 'graph_locate', { query: 'roles' }), 'stopped-graph')
    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: '继续' })
    assert.equal(await callToolCall(harness, 'task_workflow', { action: 'plan' }), undefined)
    assert.equal(await callToolCall(harness, 'graph_locate', { query: 'roles' }), undefined)
  })
})

test('非 architect 角色和未知角色不触发 architect 守卫', async () => {
  const developerHarness = createExtensionHarness([], {
    model: developer,
    availableModels: [developer, architect],
  })
  await emitExtensionEvent(developerHarness, 'session_start')
  assert.equal(await callToolCall(developerHarness, 'read'), undefined)
  assert.equal(await callToolCall(developerHarness, 'write'), undefined)
  assert.equal(await callToolCall(developerHarness, 'unknown-tool'), undefined)

  const unknownModel = { provider: 'custom', id: 'unknown-model' }
  const unknownHarness = createExtensionHarness([], {
    model: unknownModel,
    availableModels: [unknownModel],
  })
  await emitExtensionEvent(unknownHarness, 'session_start')
  assert.equal(await callToolCall(unknownHarness, 'read'), undefined)
  assert.equal(await callToolCall(unknownHarness, 'unknown-tool'), undefined)
})

test('architect 允许动作单一定义同时驱动运行时边界与工具/契约指导', async () => {
  const harness = architectHarness()
  await emitExtensionEvent(harness, 'session_start')
  await harness.tools.find(tool => tool.name === 'switch_role').execute(
    'architect',
    { role: 'architect' },
    undefined,
    undefined,
    harness.context,
  )

  for (const action of ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS) {
    assert.equal(await callToolCall(harness, 'task_workflow', { action }), undefined, action)
  }
  assert.deepEqual([...ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS], [
    'plan',
    'replan',
    'status',
    'request-replan',
    'request-goal',
  ])

  const blocked = await callToolCall(harness, 'task_workflow', { action: 'report-evidence' })
  assert.match(blocked.reason, new RegExp(ARCHITECT_ALLOWED_ACTIONS_TEXT))

  const workflowTool = harness.tools.find(tool => tool.name === 'task_workflow')
  const guidance = [workflowTool.description, ...workflowTool.promptGuidelines]
  for (const action of ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS) {
    assert.ok(guidance.some(line => line.includes(action)), `工具指导缺少 ${action}`)
  }
  assert.ok(guidance.some(line => line.includes(ARCHITECT_ALLOWED_ACTIONS_TEXT)), '工具指导必须复用同一份允许动作说明')
  assert.equal(workflowTool.parameters.properties.tasks.items.properties.contract, undefined)
  assert.equal(workflowTool.parameters.properties.coordinationHandoffId, undefined)
})

test('架构师只能在顶层切角和规划，受限脚本不对执行角色开放', async () => {
  const h = architectHarness()
  await emitExtensionEvent(h, 'session_start')
  const select = h.tools.find(tool => tool.name === 'switch_role')
  await select.execute('select', { role: 'architect' }, undefined, undefined, h.context)
  const nested = { parentToolCallId: 'batch' }
  for (const [name, input] of [
    ['switch_role', { role: 'developer-test' }],
    ['task_workflow', { action: 'replan' }],
    ['architect_codemode', { code: 'return 1' }],
    ['mcp__docs__read', {}],
  ]) {
    assertArchitectBlocked(await callToolCall(h, name, input, nested), name)
  }
  await select.execute('dev', { role: 'developer-test' }, undefined, undefined, h.context)
  assertArchitectBlocked(await callToolCall(h, 'architect_codemode'), 'developer-test')
  assert.equal(await callToolCall(h, 'codemode'), undefined)
})

test('架构师动态发现已授权来源的本地查询，注册变更、MCP 或只读自报不能扩大权限', async (t) => {
  const name = 'local_lookup'
  const sourceInfo = { path: '/extensions/lookup.ts', source: 'local', scope: 'user' }
  const tool = { name, sourceInfo, annotations: { readOnlyHint: true, openWorldHint: false } }
  const allTools = [tool]
  const h = architectHarness({ allTools, activeTools: ['read', name] })
  await emitExtensionEvent(h, 'session_start')
  await h.tools.find(tool => tool.name === 'switch_role').execute('arch', { role: 'architect' }, undefined, undefined, h.context)
  assertArchitectBlocked(await callToolCall(h, name), name)
  const old = process.env.PI_DEVFLOW_ARCHITECT_READ_TOOLS
  t.after(() => {
    if (old === undefined)
      delete process.env.PI_DEVFLOW_ARCHITECT_READ_TOOLS
    else process.env.PI_DEVFLOW_ARCHITECT_READ_TOOLS = old
  })
  process.env.PI_DEVFLOW_ARCHITECT_READ_TOOLS = JSON.stringify({ [name]: sourceInfo.path, mcp__read: sourceInfo.path, write: sourceInfo.path })
  assert.equal(await callToolCall(h, name), undefined)
  assert.match((await callToolCall(h, 'bash')).reason, /local_lookup/)
  for (const change of [
    { sourceInfo: { ...sourceInfo, path: '/changed.ts' } },
    { annotations: { readOnlyHint: true, openWorldHint: true } },
    { annotations: { ...tool.annotations, destructiveHint: true } },
    { reachesTools: () => 'all' },
    { namespace: { name: 'mcp__docs' } },
    { name: 'mcp__read' },
    { name: 'write' },
    { name: 'read', sourceInfo: { path: 'builtin:mcp', source: 'builtin' } },
    { name: 'ffgrep', sourceInfo: { ...sourceInfo, scope: 'project' } },
    { name: 'ffgrep', sourceInfo: { ...sourceInfo, source: 'git:github.com/CGOSU/pi-mcp-adapter.git' } },
    { name: 'ffgrep', sourceInfo: { ...sourceInfo, source: 'npm:other-search' } },
    { name: 'graph_locate', sourceInfo: undefined },
    { sourceInfo: { ...sourceInfo, source: 'git:github.com/CGOSU/pi-mcp-adapter.git' } },
    { name: 'graph_locate', sourceInfo: { ...sourceInfo, path: 'builtin:mcp' } },
    { sourceInfo: { scope: 'user' } },
  ]) {
    allTools[0] = { ...tool, ...change }
    assertArchitectBlocked(await callToolCall(h, allTools[0].name), allTools[0].name)
  }
})
test('非 architect 角色在工具调用入口阻断工作流规划', async () => {
  const harness = createExtensionHarness([], {
    model: developer,
    availableModels: [developer, architect],
  })
  await emitExtensionEvent(harness, 'session_start')

  for (const action of ['plan', 'replan']) {
    const result = await callToolCall(harness, 'task_workflow', { action })
    assert.equal(result?.block, true, action)
  }
  assert.equal(await callToolCall(harness, 'task_workflow', { action: 'complete' }), undefined)
})

test('architect 提示只列出当前启用且获准的直接查询，工具状态变化即时生效', async () => {
  const activeTools = ['read', 'bash']
  const bareHarness = architectHarness({
    activeTools,
    allTools: [{ name: 'read' }, { name: 'grep' }, { name: 'find' }, { name: 'ls' }, { name: 'bash' }],
  })
  await emitExtensionEvent(bareHarness, 'session_start')
  await bareHarness.tools.find(tool => tool.name === 'switch_role').execute(
    'architect',
    { role: 'architect' },
    undefined,
    undefined,
    bareHarness.context,
  )
  const bareBlocked = await callToolCall(bareHarness, 'bash', { command: 'pwd' })
  assert.match(bareBlocked.reason, /read/)
  assert.doesNotMatch(bareBlocked.reason, /grep|find|obs_recall|graph_locate/)
  const sections = {}
  await emitExtensionEvent(bareHarness, 'before_agent_start', { systemPromptOptions: { sections } })
  assert.match(sections.pi_init_runtime, /本地只读查询.*read/)
  assert.doesNotMatch(sections.pi_init_runtime, /architect_codemode|grep/)
  activeTools.push('grep', 'find', 'ls')
  assert.match((await callToolCall(bareHarness, 'bash')).reason, /read、grep、find、ls/)

  const extendedHarness = architectHarness({
    activeTools: ['read', 'grep', 'find', 'ls', 'obs_recall', 'graph_locate'],
    allTools: [
      { name: 'read' },
      { name: 'obs_recall', sourceInfo: { path: '/user/obs.ts', scope: 'user', source: 'git:github.com/NVlabs/SoL-Pi' } },
      { name: 'graph_locate', sourceInfo: { path: '/user/graph.ts', scope: 'user', source: 'git:github.com/CGOSU/pi-graph.git@dist' } },
    ],
  })
  await emitExtensionEvent(extendedHarness, 'session_start')
  await extendedHarness.tools.find(tool => tool.name === 'switch_role').execute(
    'architect',
    { role: 'architect' },
    undefined,
    undefined,
    extendedHarness.context,
  )
  const extendedBlocked = await callToolCall(extendedHarness, 'bash', { command: 'pwd' })
  assert.match(extendedBlocked.reason, /read、grep、find、ls、graph_locate、obs_recall/)
  assert.doesNotMatch(extendedBlocked.reason, /ffgrep/)
})

test('architect 切换到 docs-commit 后恢复探索能力', async () => {
  const harness = architectHarness()
  await emitExtensionEvent(harness, 'session_start')
  const switchRole = harness.tools.find(tool => tool.name === 'switch_role')

  await switchRole.execute('architect', { role: 'architect' }, undefined, undefined, harness.context)
  await switchRole.execute('docs', { role: 'docs-commit' }, undefined, undefined, harness.context)
  assert.equal(await callToolCall(harness, 'read'), undefined)
  assert.equal(await callToolCall(harness, 'grep'), undefined)
  assert.equal(await callToolCall(harness, 'browser'), undefined)
})
