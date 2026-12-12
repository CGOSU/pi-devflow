import assert from 'node:assert/strict'
import test from 'node:test'
import { EXTENSION_READ_ONLY_TOOLS } from '../src/tool-classification.ts'
import { appendWorkflowReplanDirection, applyWorkflowReplan, cancelWorkflow, completeWorkflowTask, getNextWorkflowTask, hydrateWorkflowState, requestWorkflowReplan, startWorkflowTask } from '../src/workflow.ts'
import { createWorkflowState, latestWorkflowEntry } from './support/workflow-fixtures.js'
import { callToolCall, createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

const architectModel = { provider: 'openai-codex', id: 'gpt-5.6-sol', reasoning: true, thinkingLevelMap: { max: 'max' } }
const developerModel = { provider: 'openai-codex', id: 'gpt-5.6-luna', reasoning: true, thinkingLevelMap: { max: 'max' } }
test('重规划交接携带完整身份，architect 可批量调用提示中的扩展只读工具', async () => {
  await withTempDirectory(async (directory) => {
    const state = requestWorkflowReplan(
      createWorkflowState({
        workflowId: 'replan-role-routing',
        sessionId: 'replan-session',
        summary: '重规划身份',
        tasks: [{ id: 'current', task: '继续规划', files: ['src/current.js'], acceptanceCriteria: ['完成'] }],
      }),
      { revisionId: 'revision-read', direction: '补充后续工作' },
      110,
    )
    const queries = [
      ['ffgrep', { pattern: 'rule', path: 'docs/' }],
      ['ffgrep', { pattern: 'rule', path: 'src/' }],
      ['ffgrep', { pattern: 'rule', path: 'README.md' }],
      ['fffind', { pattern: '*.md' }],
      ['graph_locate', { query: 'rule' }],
      ['graph_inspect', { id: 'rule' }],
      ['obs_recall', { id: 'observation' }],
    ]
    const harness = createExtensionHarness([
      { type: 'custom', customType: 'pi-init-workflow', data: state },
    ], {
      cwd: directory,
      sessionId: 'replan-session',
      trusted: true,
      model: architectModel,
      availableModels: [architectModel, developerModel],
      activeTools: ['read', ...EXTENSION_READ_ONLY_TOOLS, 'architect_codemode', 'switch_role'],
      allTools: [
        ...EXTENSION_READ_ONLY_TOOLS.map(name => ({
          name,
          sourceInfo: {
            scope: 'user',
            path: '/user/' + name + '.ts',
            source: name.startsWith('ff') ? 'npm:@ff-labs/pi-fff' : (name === 'obs_recall' ? 'git:github.com/NVlabs/SoL-Pi' : 'git:github.com/CGOSU/pi-graph.git'),
          },
        })),
        { name: 'read', sourceInfo: { path: 'builtin:read' } },
        { name: 'switch_role', sourceInfo: { path: '/devflow/index.ts' } },
        { name: 'task_workflow', sourceInfo: { path: '/devflow/index.ts' } },
        { name: 'architect_codemode', exposure: 'model-only', sourceInfo: { path: '/devflow/index.ts' } },
      ],
    })

    await emitExtensionEvent(harness, 'session_start')

    const message = harness.sentMessages.find(({ message: item }) => item.customType === 'pi-init-workflow-replan')
    assert.ok(message)
    const latest = latestWorkflowEntry(harness).data
    assert.deepEqual(message.message.details, {
      workflowId: latest.workflowId,
      planVersion: latest.planVersion,
      sessionId: latest.sessionId,
      recoveryGeneration: latest.recoveryGeneration,
      revisionId: latest.pendingRevision.revisionId,
      handoffId: latest.continuation.handoffId,
    })
    assert.match(message.message.content, /本地只读补查.*不执行项目代码、不连接 MCP、不写入、不提交执行任务结果/)
    assert.equal(message.message.content.match(/architect_codemode/g)?.length, 1)
    assert.doesNotMatch(message.message.content, /ALL_TOOLS|await tools\./)
    assert.doesNotMatch(message.message.content, /read、grep/)
    assert.match(message.message.content, /独立调查可交 docs-commit/)
    await emitExtensionEvent(harness, 'agent_start')
    const rejected = []
    for (const [index, [name, input]] of queries.entries()) {
      assert.ok(message.message.content.includes(name), name)
      if (await callToolCall(harness, name, input, { toolCallId: `query-${index}` }))
        rejected.push(name)
    }
    assert.deepEqual(rejected, [])
    assert.equal(harness.aborts.length, 0)
    assert.equal(harness.branch.some(entry => entry.customType === 'pi-init-user-control'), false)
    assert.equal(await callToolCall(harness, 'task_workflow', { action: 'replan' }), undefined)
    const batch = () => callToolCall(harness, 'architect_codemode', { code: 'return await tools.read({ path: "README.md" })' })
    assert.equal(await batch(), undefined)
    harness.branch.find(entry => entry.customType === 'pi-init-workflow-replan').details = { ...message.message.details, revisionId: 'stale' }
    assert.equal((await batch())?.block, true)
    await emitExtensionEvent(harness, 'session_shutdown')
  })
})

test('连续方向输入合并到同一待处理 revision，重规划前不启动旧后续任务', () => {
  const started = startWorkflowTask(
    createWorkflowState({
      summary: '合并方向',
      tasks: [
        { id: 'current', task: '当前任务', files: ['src/current.js'], acceptanceCriteria: ['完成'] },
        { id: 'old-next', task: '旧后续任务', files: ['src/old-next.js'], acceptanceCriteria: ['完成'] },
      ],
    }),
    'current',
    300,
  )
  const requested = requestWorkflowReplan(
    started,
    { revisionId: 'revision-merge', direction: '先增加缓存层' },
    310,
  )
  assert.equal(requested.status, 'running')

  const appended = appendWorkflowReplanDirection(requested, '再把报表改为异步导出', 320)
  const appendedTwice = appendWorkflowReplanDirection(appended, '  最后补充回归测试  ', 330)
  assert.equal(appendedTwice.status, 'running')
  assert.equal(appendedTwice.currentTaskId, 'current')
  assert.deepEqual(appendedTwice.pendingRevision, {
    revisionId: 'revision-merge',
    direction: '先增加缓存层\n再把报表改为异步导出\n最后补充回归测试',
    requestedAt: 310,
    requestedFromTaskId: 'current',
  })
  assert.equal(appendedTwice.revisions.length, requested.revisions.length)
  assert.equal(appendedTwice.revisions[0].direction, appendedTwice.pendingRevision.direction)
  assert.equal(getNextWorkflowTask(appendedTwice), undefined)

  const restored = hydrateWorkflowState(JSON.parse(JSON.stringify(appendedTwice))).value
  assert.deepEqual(restored.pendingRevision, appendedTwice.pendingRevision)
  assert.deepEqual(restored.revisions, appendedTwice.revisions)

  assert.throws(
    () => appendWorkflowReplanDirection(started, '无效'),
    /没有待处理的重规划请求/,
  )

  const finished = completeWorkflowTask(
    appendedTwice,
    { taskId: 'current', completionSummary: '当前任务完成', implementationRationale: '先完成当前任务再应用新的方向', verification: [{ check: 'fixture check', status: 'passed', details: 'npm test：通过' }] },
    340,
  )
  assert.equal(finished.status, 'replanning')
  assert.equal(getNextWorkflowTask(finished), undefined)

  const waitingAppend = appendWorkflowReplanDirection(finished, '等待期间追加的新要求', 350)
  assert.equal(waitingAppend.status, 'replanning')
  assert.equal(
    waitingAppend.pendingRevision.direction,
    '先增加缓存层\n再把报表改为异步导出\n最后补充回归测试\n等待期间追加的新要求',
  )

  const applied = applyWorkflowReplan(waitingAppend, {
    revisionId: 'revision-merge',
    summary: '合并后的新计划',
    tasks: [{ id: 'merged-new', task: '合并后的任务', files: ['src/new.js'], acceptanceCriteria: ['完成'] }],
  }, 360)
  assert.equal(applied.status, 'running')
  assert.equal(applied.pendingRevision, undefined)
  assert.equal(applied.tasks.some(task => task.id === 'old-next'), false)
  assert.equal(applied.revisions[0].status, 'applied')
  assert.equal(
    applied.revisions[0].direction,
    '先增加缓存层\n再把报表改为异步导出\n最后补充回归测试\n等待期间追加的新要求',
  )
  assert.equal(applied.plan.summary, '合并后的新计划')
})

test('retired clarification is rejected without losing the source state', () => {
  const state = createWorkflowState({ summary: 'plain', tasks: [{ id: 'task', task: 'work', files: ['src'], acceptanceCriteria: ['done'] }] })
  const source = { ...state, tasks: state.tasks.map(task => ({ ...task, clarification: {} })) }
  const before = structuredClone(source)
  assert.equal(hydrateWorkflowState(source).code, 'WORKFLOW_FEATURE_RETIRED')
  assert.deepEqual(source, before)
})

test('cancelling discards a pending replan instead of recording it as applied', () => {
  const state = requestWorkflowReplan(createWorkflowState({
    summary: '取消重规划',
    tasks: [{ id: 'task', task: 'work', files: ['src'], acceptanceCriteria: ['done'] }],
  }), { revisionId: 'revision-drop', direction: '改方向' }, 110)
  const cancelled = cancelWorkflow(state, 120)
  assert.equal(cancelled.revisions[0].status, 'discarded')
  assert.equal(cancelled.revisions[0].discardedAt, 120)
  assert.equal(cancelled.revisions[0].appliedAt, undefined)
  const restored = hydrateWorkflowState(structuredClone(cancelled))
  assert.equal(restored.ok, true, restored.message)
  assert.equal(restored.value.revisions[0].status, 'discarded')
  assert.equal(restored.value.revisions[0].discardedAt, 120)
})
