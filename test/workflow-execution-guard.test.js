import assert from 'node:assert/strict'
import test from 'node:test'
import { createRoleRecovery } from '../extensions/role/role-recovery.ts'
import { createWorkflowMessages } from '../extensions/workflow/workflow-messages.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'

function fixture() {
  const state = createExtensionRuntimeState()
  state.activeRole = { role: 'developer-test', provider: 'test', model: 'dev', thinkingLevel: 'max' }
  state.workflowState = { status: 'paused', pauseReason: 'handoff-outcome-unknown', tasks: [{ id: 'task', status: 'blocked', outcomeUnknown: true }] }
  const recovery = createRoleRecovery({ on() {}, appendEntry() {} }, state)
  return { state, recovery }
}

test('确认角色不会解除暂停工作流的执行门', () => {
  const { state, recovery } = fixture()
  state.roleRecoveryPending = true
  recovery.acknowledge('developer-test')
  assert.equal(state.roleRecoveryPending, false)
  for (const toolName of ['edit', 'write', 'bash', 'powershell', 'custom_mutation'])
    assert.equal(recovery.guardToolCall({ toolName, input: {} })?.code, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED', toolName)
  for (const toolName of ['read', 'grep', 'find', 'ls', 'switch_role'])
    assert.equal(recovery.guardToolCall({ toolName, input: {} }), undefined, toolName)
  assert.equal(recovery.guardToolCall({ toolName: 'task_workflow', input: { action: 'status' } }), undefined)
})

test('architect 本地只读权限不解除未知结果暂停或授予重试执行权', () => {
  const { state, recovery } = fixture()
  state.activeRole.role = 'architect'
  state.roleRecoveryPending = true
  recovery.acknowledge('architect')
  assert.equal(state.roleRecoveryPending, false)
  for (const toolName of ['read', 'grep', 'find', 'ls']) {
    assert.equal(recovery.guardToolCall({ toolName, input: {} }), undefined, toolName)
  }
  for (const toolName of ['ffgrep', 'fffind', 'graph_locate', 'graph_inspect', 'obs_recall', 'edit', 'write', 'bash', 'codemode', 'architect_codemode']) {
    assert.equal(recovery.guardToolCall({ toolName, input: {} })?.code, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED', toolName)
  }
  assert.equal(state.workflowState.status, 'paused')
  assert.equal(state.workflowState.tasks[0].outcomeUnknown, true)
  for (const action of ['complete', 'block', 'retry', 'replan']) {
    assert.equal(recovery.guardToolCall({ toolName: 'task_workflow', input: { action, confirmUnknownOutcome: true } })?.code, action === 'retry' || action === 'replan' ? 'WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED' : 'WORKFLOW_EXECUTION_NOT_AUTHORIZED', action)
  }
  assert.equal(recovery.guardToolCall({ toolName: 'task_workflow', input: { action: 'status' } }), undefined)
  assert.equal(recovery.guardToolCall({ toolName: 'switch_role', input: { role: 'developer-test' } }), undefined)
})

function replanFixture() {
  const { state, recovery } = fixture()
  state.activeRole.role = 'architect'
  state.workflowState = {
    status: 'replanning',
    pendingRevision: { revisionId: 'r1', direction: '补查规则' },
    continuation: { kind: 'replan', revisionId: 'r1', handoffId: 'h1', phase: 'queued' },
    tasks: [{ id: 'task', status: 'blocked', dependsOn: [] }],
  }
  const guard = (toolName = 'ffgrep') => recovery.guardToolCall({ toolName, input: {} })?.code
  return { state, workflow: state.workflowState, guard }
}

test('扩展只读查询仅对已派发的当前重规划生效，不能授权执行', () => {
  const { state, workflow, guard } = replanFixture()
  const denied = 'WORKFLOW_EXECUTION_NOT_AUTHORIZED'
  assert.equal(guard(), undefined)
  for (const name of ['edit', 'write', 'bash', 'codemode', 'mcp', 'unknown'])
    assert.equal(guard(name), denied, name)
  state.activeRole.role = 'developer-test'
  assert.equal(guard(), denied)
  state.activeRole.role = 'architect'
  const queued = workflow.continuation
  for (const change of [{ phase: 'pending' }, { phase: 'dispatching' }, { revisionId: 'old' }, { handoffId: undefined }]) {
    workflow.continuation = { ...queued, ...change }
    assert.equal(guard(), denied, JSON.stringify(change))
  }
})

test('重规划中的停止与恢复保护仍优先于扩展只读权限', () => {
  for (const [key, value, code] of [
    ['userStopRequested', true, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED'],
    ['pendingWorkflowRecovery', {}, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED'],
    ['workflowRestoreError', { code: 'invalid' }, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED'],
    ['roleRecoveryPending', true, 'ROLE_RECOVERY_REQUIRED'],
    ['roleRecoveryPersistenceFailed', true, 'ROLE_RECOVERY_REQUIRED'],
  ]) {
    const { state, guard } = replanFixture()
    state[key] = value
    assert.equal(guard(), code, key)
    assert.equal(guard('architect_codemode'), code, key)
  }
})

test('重规划有未知结果时仅允许核心只读查询，职责待恢复时提示和守卫均禁止查询', () => {
  const { state, workflow, guard } = replanFixture()
  const tools = [
    ...['read', 'grep', 'find', 'ls'].map(name => ({ name, sourceInfo: { path: 'builtin:' + name } })),
    { name: 'ffgrep', sourceInfo: { scope: 'user', path: '/user/ffgrep.ts', source: 'npm:@ff-labs/pi-fff' } },
    { name: 'switch_role', sourceInfo: { path: '/devflow/index.ts' } },
    { name: 'architect_codemode', exposure: 'model-only', sourceInfo: { path: '/devflow/index.ts' } },
  ]
  const pi = { getAllTools: () => tools, getActiveTools: () => tools.map(tool => tool.name) }
  const messages = createWorkflowMessages(state, { pi })
  const prompt = () => messages.workflowReplanPrompt({ isProjectTrusted: () => true })
  assert.match(prompt(), /ffgrep.*architect_codemode/s)
  workflow.tasks[0].outcomeUnknown = true
  assert.equal(guard(), 'WORKFLOW_EXECUTION_NOT_AUTHORIZED')
  assert.equal(guard('read'), undefined)
  assert.match(prompt(), /read、grep、find、ls/)
  assert.doesNotMatch(prompt(), /ffgrep|architect_codemode/)
  state.roleRecoveryPending = true
  assert.equal(guard('read'), 'ROLE_RECOVERY_REQUIRED')
  assert.doesNotMatch(prompt(), /read、|ffgrep|architect_codemode/)
})

test('模型自行填写确认布尔值不能授权结果未知的任务重放', () => {
  const { recovery } = fixture()
  const result = recovery.guardToolCall({ toolName: 'task_workflow', input: { action: 'retry', taskId: 'task', confirmUnknownOutcome: true } })
  assert.equal(result?.code, 'WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED')
  assert.match(result.message, /confirm-unknown-outcome/)
})

test('恢复失败及待持久化恢复状态阻止执行，正常运行不被暂停门干扰', () => {
  const { state, recovery } = fixture()
  state.workflowState.status = 'running'
  assert.equal(recovery.guardToolCall({ toolName: 'edit', input: {} }), undefined)
  state.pendingWorkflowRecovery = state.workflowState
  assert.equal(recovery.guardToolCall({ toolName: 'edit', input: {} })?.code, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED')
  delete state.pendingWorkflowRecovery
  state.workflowRestoreError = { code: 'WORKFLOW_INVALID', message: 'invalid' }
  assert.equal(recovery.guardToolCall({ toolName: 'bash', input: {} })?.code, 'WORKFLOW_EXECUTION_NOT_AUTHORIZED')
})
test('结构化拒绝保留恢复、未知结果、暂停执行的优先级并适配宿主边界', () => {
  const { state } = fixture()
  const diagnostics = [], rejected = []
  state.traceHandoff = (_ctx, _event, data) => diagnostics.push(data)
  const recovery = createRoleRecovery({ on() {} }, state, (_event, _ctx, code) => rejected.push(code))
  const event = { toolName: 'task_workflow', toolCallId: 'denied', input: { action: 'retry', confirmUnknownOutcome: true } }
  state.roleRecoveryPending = true
  for (const [code, input] of [
    ['ROLE_RECOVERY_REQUIRED', event.input],
    ['WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED', event.input],
    ['WORKFLOW_EXECUTION_NOT_AUTHORIZED', { action: 'complete' }],
  ]) {
    event.input = input
    const denial = recovery.guardToolCall(event)
    assert.equal(denial.code, code)
    assert.deepEqual(recovery.onToolCall(event, {}), { block: true, reason: denial.message })
    assert.equal(diagnostics.at(-1).code, code)
    assert.equal(rejected.at(-1), code)
    state.roleRecoveryPending = false
  }
  assert.equal(state.workflowState.status, 'paused')
  assert.equal(state.workflowState.tasks[0].outcomeUnknown, true)
})

test('模型不能借重规划确认布尔值重放未知副作用', () => {
  const { state, recovery } = fixture()
  state.workflowState.status = 'replanning'
  assert.equal(recovery.guardToolCall({ toolName: 'task_workflow', input: { action: 'replan', confirmUnknownOutcome: true } })?.code, 'WORKFLOW_UNKNOWN_OUTCOME_CONFIRMATION_REQUIRED')
  assert.equal(recovery.guardToolCall({ toolName: 'task_workflow', input: { action: 'replan' } }), undefined)
})
