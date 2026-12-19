import assert from 'node:assert/strict'
import test from 'node:test'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { createWorkflowState, workflowMessageIdentity, markWorkflowTaskStarted, latestWorkflowEntry } from './support/workflow-fixtures.js'
import { completeWorkflowTask, startWorkflowTask, requestWorkflowReplan } from '../src/workflow.ts'
import { withTempDirectory } from './support/temp-directory.js'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const developerModel = { provider: 'openai-codex', id: 'gpt-5.6-luna', reasoning: true, thinkingLevelMap: { max: 'max' } }
const architectModel = { provider: 'openai-codex', id: 'gpt-5.6-sol', reasoning: true, thinkingLevelMap: { max: 'max' } }

function tasks() {
  return [{ id: 'first', task: '执行第一项', files: ['src/first.js'], acceptanceCriteria: ['完成'] }]
}

async function writeConfig(directory, role = 'developer-test', model = developerModel) {
  await mkdir(path.join(directory, '.pi'), { recursive: true })
  await writeFile(path.join(directory, '.pi', 'role-models.json'), `${JSON.stringify({
    schemaVersion: 2,
    mode: 'auto',
    workflowMode: 'on',
    roleModels: { [role]: { provider: model.provider, model: model.id, thinkingLevel: 'max' } },
  }, null, 2)}\n`)
}

async function taskHarness(directory, { state, sessionId = 'test-session', model = developerModel, role = 'developer-test', appendEntry } = {}) {
  await writeConfig(directory, role, model)
  const initial = state ?? createWorkflowState({ summary: 'attempt identity', tasks: tasks() }, 100)
  const harness = createExtensionHarness([
    { type: 'custom', customType: 'pi-init-workflow', data: initial },
  ], {
    cwd: directory,
    trusted: true,
    sessionId,
    appendEntry,
    model,
    availableModels: [developerModel, architectModel],
  })
  await emitExtensionEvent(harness, 'session_start')
  return harness
}

function completeParams(identity) {
  return {
    ...identity,
    action: 'complete',
    taskId: 'first',
    completionSummary: '第一项完成',
    implementationRationale: '按当前 attempt 验收',
    verification: [{ check: 'fixture check', status: 'passed', details: 'node --test 通过' }],
  }
}

function identityFromText(content, label) {
  const line = content.split('\n').find(item => item.startsWith(label))
  assert.ok(line, `status 缺少身份字段：${label}`)
  return JSON.parse(line.slice(label.length))
}

test('自动调度只回传一次身份与进度，审阅、详情和展开视图保留计划正文', async () => {
  for (const reviewRequired of [true, false]) {
    await withTempDirectory(async (directory) => {
      await writeConfig(directory, 'architect', architectModel)
      const harness = createExtensionHarness([], { cwd: directory, trusted: true, model: architectModel, availableModels: [architectModel, developerModel] })
      await emitExtensionEvent(harness, 'session_start')
      const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
      const result = await workflow.execute('plan', {
        action: 'plan',
        summary: '持久化目标',
        tasks: tasks(),
        reviewRequired,
      }, undefined, undefined, harness.context)
      const text = result.content[0].text
      const view = result.details.workflowPresentation.view
      assert.equal(result.terminate, true)
      assert.deepEqual(identityFromText(text, '当前基础动作身份 JSON（后续变更动作仍须满足状态限制）：'), view.identity.action)
      assert.equal(result.details.tasks[0].task, '执行第一项')
      const expanded = workflow.renderResult(result, { expanded: true }, harness.context.ui.theme, { isError: false }).render(300).join('\n')
      assert.match(expanded, /执行第一项/)
      if (reviewRequired) {
        assert.match(text, /执行第一项/)
        assert.match(text, /审阅后再执行/)
        assert.doesNotMatch(text, /自动切换/)
        return
      }
      assert.doesNotMatch(text, /持久化目标|执行第一项/)
      assert.equal(text.split(view.identity.action.workflowId).length, 2)
      assert.match(text, /等待调度.*0\/1/)
      assert.match(text, /自动切换/)
      const full = await workflow.execute('inspect', { action: 'status', detail: 'full' }, undefined, undefined, harness.context)
      assert.match(full.content[0].text, /执行第一项/)
    })
  }
})

test('status 的模型可见内容包含可直接提交的当前身份且保持只读', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const identity = workflowMessageIdentity(harness)
    const branchLength = harness.branch.length
    const status = await workflow.execute('status', { action: 'status' }, undefined, undefined, harness.context)
    const content = status.content[0].text
    const baseIdentity = {
      workflowId: identity.workflowId,
      planVersion: identity.planVersion,
      sessionId: identity.sessionId,
      recoveryGeneration: identity.recoveryGeneration,
    }

    assert.deepEqual(identityFromText(content, '当前基础动作身份 JSON（后续变更动作仍须满足状态限制）：'), baseIdentity)
    assert.deepEqual(identityFromText(content, '当前任务结果身份 JSON（complete/block）：'), identity)
    const taskPrompt = harness.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-task').message.content
    assert.match(taskPrompt, /身份由运行时绑定/)
    assert.doesNotMatch(taskPrompt, /"nextAction"|"sessionId"|轻量交接快照/)
    assert.match(taskPrompt, /执行第一项/)
    assert.match(taskPrompt, /独立只读.*同轮.*依赖.*分步/)
    assert.match(taskPrompt, /验收通过.*直接 complete/)
    assert.match(taskPrompt, /verification.*逐项.*check.*短名.*范围/)
    assert.match(taskPrompt, /details.*真实退出码.*验收关键结果.*数值.*验证限制.*失败.*未跑原因/)
    assert.match(taskPrompt, /receipts.*短标签.*不复述验证/)
    assert.match(taskPrompt, /receipts\.evidenceId.*来源ID=/)
    assert.match(taskPrompt, /仅缺.*来源.*checkpoint.*revision.*status\(detail=sources\)/)
    validateToolArguments(workflow, { name: workflow.name, arguments: { action: 'status', detail: 'sources' } })
    assert.deepEqual(harness.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-task').message.details, identity)
    assert.equal(harness.branch.length, branchLength)
    assert.equal(status.details.workflowPresentation.kind, 'workflow-status')
    assert.equal(latestWorkflowEntry(harness).data.workflowPresentation, undefined)
    assert.equal(latestWorkflowEntry(harness).data.handoff.phase, 'queued')
  })
})

test('queued handoff 可在匹配的结果调用中补记开始，重复或缺少身份仍被拒绝', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const identity = workflowMessageIdentity(harness)

    await assert.rejects(
      workflow.execute('missing-identity', { ...completeParams(identity), handoffId: undefined }, undefined, undefined, harness.context),
      { code: 'WORKFLOW_ACTION_IDENTITY_MISSING' },
    )
    const queued = latestWorkflowEntry(harness).data
    assert.equal(queued.handoff.phase, 'queued')
    assert.equal(queued.tasks[0].executionStartedAt, undefined)

    const completed = await workflow.execute('complete', completeParams(identity), undefined, undefined, harness.context)
    assert.equal(completed.details.status, 'completed')
    assert.equal(completed.details.workflowPresentation.kind, 'workflow-completion')
    assert.equal(completed.details.workflowPresentation.view.finalTask.id, 'first')
    assert.match(completed.content[0].text, /^工作流完成报告/)
    const completionTui = workflow.renderResult(
      completed,
      { expanded: false, isPartial: false },
      harness.context.ui.theme,
      { isError: false },
    ).render(300).join('\n')
    assert.match(completionTui, /第一项完成/)
    assert.ok(completed.details.workflowPresentation.view.reportId)
    const historical = structuredClone(completed)
    delete historical.details.workflowPresentation.view.reportId
    historical.details.workflowPresentation.view.reportScheduled = true
    const previous = workflow.renderResult(historical, { expanded: false }, harness.context.ui.theme, { isError: false })
    assert.match(previous.render(120).join('\n'), /第一项完成/)
    assert.equal(completed.details.tasks[0].executionStartedAt !== undefined, true)
    assert.equal(completed.details.recoveryGeneration, identity.recoveryGeneration + 1)
    assert.equal(latestWorkflowEntry(harness).data.workflowPresentation, undefined)
    await assert.rejects(
      workflow.execute('duplicate-complete', completeParams(identity), undefined, undefined, harness.context),
      { code: 'WORKFLOW_ACTION_IDENTITY_STALE' },
    )
  })
})

test('完成后用户输入取消报告派发，工具仍逐项展示未处理事项', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const tool = harness.tools.find(tool => tool.name === 'task_workflow')
    const params = { ...completeParams(workflowMessageIdentity(harness)), followUps: ['确认上线时间'] }
    const result = await tool.execute('complete', params, undefined, undefined, harness.context)
    const component = tool.renderResult(result, { expanded: false }, harness.context.ui.theme, { isError: false, toolCallId: 'complete' })
    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: '先等一下' })
    await emitExtensionEvent(harness, 'agent_settled')
    assert.equal(harness.sentMessages.some(({ message }) => message.customType === 'pi-init-workflow-delivery-report'), false)
    assert.match(component.render(120).join('\n'), /待处理.*确认上线时间/)
    assert.equal(latestWorkflowEntry(harness).data.status, 'completed')
  })
})

test('完成时保留编辑索引、显式回执和待处理项，仅声明的成功来源可供查证', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const tool = harness.tools.find(tool => tool.name === 'task_workflow')
    const params = completeParams(workflowMessageIdentity(harness))
    for (const [id, name, args] of [['change', 'edit', { path: 'src/first.js' }], ['publish', 'bash', { command: 'verify' }]]) {
      harness.branch.push({ type: 'message', id: id + '-call', message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id, name, arguments: args }],
      } }, { type: 'message', id: id + '-source', message: {
        role: 'toolResult',
        toolCallId: id,
        toolName: name,
        isError: false,
        content: [{ type: 'text', text: 'build 782, private output' }],
      } })
    }
    await assert.rejects(tool.execute('invalid', { ...params, receipts: [{ summary: 'build 782', evidenceId: 'foreign' }] }, undefined, undefined, harness.context), { code: 'TASK_MEMORY_VERIFICATION_INVALID' })
    assert.equal(latestWorkflowEntry(harness).data.tasks[0].status, 'in_progress')
    const result = await tool.execute('complete', {
      ...params,
      receipts: [{ summary: 'build 782', evidenceId: 'publish-source' }],
      followUps: ['请确认上线时间'],
    }, undefined, undefined, harness.context)
    const task = latestWorkflowEntry(harness).data.tasks[0]
    assert.deepEqual(task.delivery.changes, [{ path: 'src/first.js', sourceId: 'change-source' }])
    assert.deepEqual(task.verificationEvidenceIds, ['publish-source'])
    assert.match(result.content[0].text, /build 782.*publish-source/)
    assert.doesNotMatch(result.content[0].text, /private output/)
    const render = expanded => tool.renderResult(result, { expanded }, harness.context.ui.theme, { isError: false }).render(120).join('\n')
    assert.match(render(false), /需注意：1项待处理/)
    assert.match(render(false), /待处理.*请确认上线时间/)
    assert.doesNotMatch(render(false), /build 782|change-source|publish-source/)
    assert.match(render(true), /待处理.*请确认上线时间/)
    assert.match(render(true), /src\/first.js.*change-source/)
    assert.match(render(true), /build 782.*publish-source/)
    await emitExtensionEvent(harness, 'message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '上线安排取决于维护窗口。' }] } })
    await emitExtensionEvent(harness, 'agent_settled')
    await emitExtensionEvent(harness, 'agent_settled')
    const reports = harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-delivery-report')
    assert.equal(reports.length, 1)
    assert.equal(reports[0].options.triggerTurn, false)
    assert.equal(reports[0].message.details.reportId, result.details.workflowPresentation.view.reportId)
    assert.match(render(false), /待处理.*请确认上线时间/, 'Without a renderer, dispatch alone cannot hide the summary.')
    assert.match(reports[0].message.content, /待处理.*请确认上线时间/)
    assert.match(reports[0].message.content, /第一项完成/)
    assert.doesNotMatch(reports[0].message.content, /private output|change-source|publish-source/)
  })
})

test('只从直接依赖派单提取遗留编号，本任务成功来源验证后结算一次，保留其他未执行项', async () => {
  await withTempDirectory(async (directory) => {
    const planned = createWorkflowState({ summary: '补验', tasks: [
      ...tasks(),
      { id: 'follow', task: '补充核验', files: ['src'], acceptanceCriteria: ['核验样本'], dependsOn: ['first'] },
    ] }, 100)
    const state = completeWorkflowTask(startWorkflowTask(planned, 'first', 101), {
      ...completeParams({}),
      verification: [
        { check: '导出', status: 'failed', details: '缺少样本' },
        { check: '正式环境', status: 'not-run', details: '缺少授权' },
      ],
      delivery: { followUps: ['核对样本'] },
    }, 102)
    const harness = await taskHarness(directory, { state })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const prompt = harness.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-task').message.content
    const ids = [...prompt.matchAll(/issueId=([a-z0-9-]+:[a-z-]+:\d+)/gu)].map(match => match[1])
    assert.deepEqual(ids.sort(), ['first:check:1', 'first:check:2', 'first:follow-up:1'])
    harness.branch.push({ type: 'message', id: 'sample-call', message: {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'sample', name: 'bash', arguments: { command: 'check' } }],
    } }, { type: 'message', id: 'sample-result', message: {
      role: 'toolResult',
      toolCallId: 'sample',
      toolName: 'bash',
      isError: false,
      content: [{ type: 'text', text: 'private sample' }],
    } })
    const complete = (source) => {
      const params = validateToolArguments(workflow, { name: 'task_workflow', arguments: {
        ...completeParams(workflowMessageIdentity(harness)),
        taskId: 'follow',
        completionSummary: '已核验导出样本',
        verification: [{ check: '样本核验', status: 'passed', details: '导出内容匹配' }],
        evidenceIds: [source],
        resolutions: [ids[0], ids[2]].map(issueId => ({ issueId, verificationIndex: 1, evidenceId: source })),
      } })
      return workflow.execute('complete-follow', params, undefined, undefined, harness.context)
    }
    await assert.rejects(complete('foreign-source'), { code: 'TASK_MEMORY_VERIFICATION_INVALID' })
    assert.equal(latestWorkflowEntry(harness).data.tasks[1].status, 'in_progress')
    const result = await complete('sample-result')
    assert.match(result.content[0].text, /已解决：核对样本/)
    assert.match(result.content[0].text, /验证记录：\[失败\] 导出/)
    await emitExtensionEvent(harness, 'agent_settled')
    const status = await workflow.execute('after', { action: 'status' }, undefined, undefined, harness.context)
    const reports = harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-delivery-report')
    assert.equal(reports.length, 1)
    for (const text of [reports[0].message.content, status.content[0].text]) {
      assert.match(text, /未执行.*正式环境.*缺少授权/)
      assert.doesNotMatch(text, /缺少样本|待处理|private sample|验证失败/)
    }
  })
})

test('中间任务使用显式任务完成展示类别并保留模型报告内容', async () => {
  await withTempDirectory(async (directory) => {
    const state = createWorkflowState({
      summary: '两阶段完成报告',
      tasks: [
        { id: 'first', task: '执行第一项', files: ['src/first.js'], acceptanceCriteria: ['完成'] },
        { id: 'second', task: '执行第二项', files: ['src/second.js'], acceptanceCriteria: ['完成'] },
      ],
    }, 100)
    const harness = await taskHarness(directory, { state })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const completed = await workflow.execute('complete-first', completeParams(workflowMessageIdentity(harness)), undefined, undefined, harness.context)

    assert.equal(completed.details.status, 'running')
    assert.equal(completed.details.workflowPresentation.kind, 'task-completion')
    assert.equal(completed.details.workflowPresentation.continuation, 'next-task')
    assert.equal(completed.details.workflowPresentation.view.task.id, 'first')
    assert.match(completed.content[0].text, /^任务完成报告/)
    const rendered = workflow.renderResult(
      completed,
      { expanded: false, isPartial: false },
      harness.context.ui.theme,
      { isError: false },
    ).render(300).join('\n')
    assert.match(rendered, /下一任务将自动开始/)
    assert.equal(latestWorkflowEntry(harness).data.workflowPresentation, undefined)
  })
})

test('queued handoff 的 block 同样先记录任务启动', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const identity = workflowMessageIdentity(harness)
    const blocked = await workflow.execute('block', {
      ...identity,
      action: 'block',
      taskId: 'first',
      reason: '执行时发现真实阻塞',
    }, undefined, undefined, harness.context)

    assert.equal(blocked.details.status, 'paused')
    assert.equal(blocked.details.tasks[0].executionStartedAt !== undefined, true)
    assert.equal(blocked.details.pauseReason, 'task-blocked')
  })
})

test('queued handoff 身份错误或当前 branch 缺少交接消息时不补记任务开始', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const identity = workflowMessageIdentity(harness)
    const invalidIdentity = { ...identity, recoveryGeneration: identity.recoveryGeneration + 1 }
    const invalidType = { ...identity, recoveryGeneration: String(identity.recoveryGeneration) }

    await assert.rejects(
      workflow.execute('invalid-identity-type', completeParams(invalidType), undefined, undefined, harness.context),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_ACTION_IDENTITY_INVALID')
        const diagnostic = JSON.parse(error.message.slice('[PI-INIT_WORKFLOW_ERROR] '.length))
        assert.deepEqual(diagnostic.mismatchedFields, ['recoveryGeneration'])
        assert.equal(diagnostic.expected.recoveryGeneration, identity.recoveryGeneration)
        assert.equal(diagnostic.received.recoveryGeneration, String(identity.recoveryGeneration))
        return true
      },
    )
    await assert.rejects(
      workflow.execute('stale-queued-result', completeParams(invalidIdentity), undefined, undefined, harness.context),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_ACTION_IDENTITY_STALE')
        const marker = '[PI-INIT_WORKFLOW_ERROR] '
        assert.ok(error.message.startsWith(marker))
        const diagnostic = JSON.parse(error.message.slice(marker.length))
        assert.deepEqual(diagnostic.mismatchedFields, ['recoveryGeneration'])
        assert.equal(diagnostic.expected.recoveryGeneration, identity.recoveryGeneration)
        assert.equal(diagnostic.received.recoveryGeneration, invalidIdentity.recoveryGeneration)
        assert.ok(diagnostic.nextAction)
        return true
      },
    )
    let current = latestWorkflowEntry(harness).data
    assert.equal(current.handoff.phase, 'queued')
    assert.equal(current.tasks[0].executionStartedAt, undefined)

    harness.context.model = architectModel
    await assert.rejects(
      workflow.execute('wrong-role-queued-result', {
        ...identity,
        action: 'block',
        taskId: 'first',
        reason: '不应在错误角色下补记开始',
      }, undefined, undefined, harness.context),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_TASK_ROLE_MISMATCH')
        assert.equal(error.details.requiredRole, 'developer-test')
        assert.notEqual(error.details.activeRole, 'developer-test')
        return true
      },
    )
    current = latestWorkflowEntry(harness).data
    assert.equal(current.handoff.phase, 'queued')
    assert.equal(current.tasks[0].executionStartedAt, undefined)
    harness.context.model = developerModel

    const messageIndex = harness.branch.findLastIndex(entry => entry.type === 'custom_message' && entry.customType === 'pi-init-workflow-task')
    harness.branch.splice(messageIndex, 1)
    await assert.rejects(
      workflow.execute('missing-branch-result', completeParams(identity), undefined, undefined, harness.context),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_HANDOFF_NOT_EXECUTING')
        assert.equal(error.details.branchMatched, false)
        return true
      },
    )
    current = latestWorkflowEntry(harness).data
    assert.equal(current.handoff.phase, 'queued')
    assert.equal(current.tasks[0].executionStartedAt, undefined)
  })
})

test('恢复已排队/已启动的任务转为未知结果，旧回调被隔离且 retry 要显式确认', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const oldIdentity = workflowMessageIdentity(harness)
    await emitExtensionEvent(harness, 'agent_start')

    await emitExtensionEvent(harness, 'session_tree')
    const restored = latestWorkflowEntry(harness).data
    assert.equal(restored.status, 'paused')
    assert.equal(restored.pauseReason, 'handoff-outcome-unknown')
    assert.equal(restored.tasks[0].outcomeUnknown, true)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    await assert.rejects(
      workflow.execute('late-old-result', completeParams(oldIdentity), undefined, undefined, harness.context),
      { code: 'WORKFLOW_ACTION_IDENTITY_STALE' },
    )

    const command = harness.commands.get('devflow')
    await command.handler('workflow retry first', harness.context)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    assert.equal(harness.notifications.some(({ message }) => message.includes('核对外部副作用')), true)

    await command.handler('workflow retry first --confirm-unknown-outcome', harness.context)
    const messages = harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task')
    assert.equal(messages.length, 2)
    const nextIdentity = messages.at(-1).message.details
    assert.notEqual(nextIdentity.attemptId, oldIdentity.attemptId)
    assert.notEqual(nextIdentity.handoffId, oldIdentity.handoffId)
    assert.notEqual(nextIdentity.recoveryGeneration, oldIdentity.recoveryGeneration)
  })
})

test('执行时间戳优先于损坏的 prepared 阶段，恢复不会重放已有启动证据的 attempt', async () => {
  await withTempDirectory(async (directory) => {
    const prepared = createWorkflowState({ summary: '启动证据', tasks: tasks() }, 100)
    const executed = markWorkflowTaskStarted(startWorkflowTask(prepared, 'first', 110), 'first', 120)
    const inconsistent = { ...executed, handoff: { ...executed.handoff, phase: 'prepared' } }
    const harness = await taskHarness(directory, { state: inconsistent })
    const restored = harness.entries.findLast(entry => entry.type === 'pi-init-workflow').data
    assert.equal(restored.status, 'paused')
    assert.equal(restored.tasks[0].outcomeUnknown, true)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 0)
  })
})

test('排队状态持久化失败时按未知结果暂停，不能以普通 block 方式免确认重试', async () => {
  await withTempDirectory(async (directory) => {
    let failedQueuedWrite = false
    const harness = await taskHarness(directory, {
      appendEntry(type, data) {
        if (!failedQueuedWrite && type === 'pi-init-workflow' && data.handoff?.phase === 'queued') {
          failedQueuedWrite = true
          throw new Error('排队状态写入失败')
        }
      },
    })
    const state = harness.entries.findLast(entry => entry.type === 'pi-init-workflow').data
    assert.equal(state.status, 'paused')
    assert.equal(state.pauseReason, 'handoff-outcome-unknown')
    assert.equal(state.tasks[0].outcomeUnknown, true)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)

    await emitExtensionEvent(harness, 'agent_settled')
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    await harness.commands.get('devflow').handler('workflow retry first', harness.context)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 1)
    assert.equal(harness.notifications.some(({ message }) => message.includes('执行结果未知')), true)
  })
})

test('legacy local in_progress 状态只迁移为需核对暂停，不自动重放且不改旧 entry', async () => {
  await withTempDirectory(async (directory) => {
    const legacy = {
      version: 3,
      executor: 'local',
      status: 'running',
      plan: { summary: '旧任务', constraints: [] },
      tasks: [{
        id: 'first',
        task: '可能已执行的旧任务',
        role: 'developer-test',
        files: ['src/first.js'],
        acceptanceCriteria: ['完成'],
        dependsOn: [],
        status: 'in_progress',
        executionStartedAt: 120,
      }],
      currentTaskId: 'first',
      nudgeCount: 0,
      revisions: [],
      createdAt: 100,
      updatedAt: 120,
    }
    const original = JSON.stringify(legacy)
    const harness = await taskHarness(directory, { state: legacy })
    const migrated = latestWorkflowEntry(harness).data
    assert.equal(migrated.tasks[0].status, 'blocked')
    assert.equal(migrated.tasks[0].outcomeUnknown, true)
    assert.equal(migrated.status, 'paused')
    assert.equal(harness.branch[0].data, legacy)
    assert.equal(JSON.stringify(harness.branch[0].data), original)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 0)
  })
})

test('旧工作流中的 architect 执行任务只报告错误，不改写或派发；用户可显式取消', async () => {
  await withTempDirectory(async (directory) => {
    const invalid = createWorkflowState({ summary: '旧 architect 执行任务', tasks: tasks() }, 100)
    invalid.tasks[0].role = 'architect'
    const original = JSON.stringify(invalid)
    const harness = await taskHarness(directory, { state: invalid })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')

    const status = await workflow.execute('invalid-role-status', { action: 'status' }, undefined, undefined, harness.context)
    assert.equal(status.details.error.code, 'WORKFLOW_EXECUTION_ROLE_FORBIDDEN')
    assert.equal(status.details.recovery.kind, 'recoverable')
    assert.equal(status.details.recovery.action, 'cancel-valid-state')
    assert.equal(status.details.recovery.stateAllowsAction, true)
    assert.match(status.content[0].text, /可执行 \/devflow workflow cancel/)
    assert.match(status.content[0].text, /不会改写原记录或派发任务/)
    assert.equal(JSON.stringify(harness.branch[0].data), original)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 0)

    const branchLength = harness.branch.length
    await harness.commands.get('devflow').handler('workflow discard-recovery unrelated-entry --confirm-unknown-outcome', harness.context)
    assert.equal(harness.branch.length, branchLength)
    assert.match(harness.notifications.at(-1).message, /可恢复状态/)

    await harness.commands.get('devflow').handler('workflow cancel', harness.context)
    assert.equal(JSON.stringify(harness.branch[0].data), original)
    assert.equal(harness.branch.at(-1).data.status, 'cancelled')
  })
})

test('forked session 的旧 workflow 状态 fail-closed', async () => {
  await withTempDirectory(async (directory) => {
    const state = createWorkflowState({ summary: 'fork guard', tasks: tasks(), sessionId: 'original-session' }, 100)
    const harness = await taskHarness(directory, {
      state,
      sessionId: 'forked-session',
      model: architectModel,
      role: 'architect',
    })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const status = await workflow.execute('status', { action: 'status' }, undefined, undefined, harness.context)
    assert.equal(status.details.error.code, 'WORKFLOW_SESSION_MISMATCH')
    assert.equal(status.details.recovery.kind, 'recoverable')
    assert.equal(status.details.recovery.action, 'switch-session-or-plan')
    assert.doesNotMatch(status.content[0].text, /discard-recovery/)
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-task').length, 0)
    assert.equal(harness.branch.length, 1)

    const newPlan = await workflow.execute('new-fork-plan', {
      action: 'plan',
      summary: '当前 session 的新工作流',
      tasks: [{ id: 'new-task', task: '新的安全任务', files: ['src/new.js'], acceptanceCriteria: ['完成'] }],
    }, undefined, undefined, harness.context)
    assert.equal(newPlan.details.sessionId, 'forked-session')
    assert.notEqual(newPlan.details.workflowId, state.workflowId)
    await assert.rejects(
      workflow.execute('old-session-result', {
        workflowId: state.workflowId,
        planVersion: state.planVersion,
        sessionId: state.sessionId,
        recoveryGeneration: state.recoveryGeneration,
        taskId: 'first',
        attemptId: 'old-attempt',
        handoffId: 'old-handoff',
        ...completeParams({}),
      }, undefined, undefined, harness.context),
      { code: 'WORKFLOW_SESSION_MISMATCH' },
    )
  })
})

test('新用户方向使旧 revision handoff 失效，只有最新身份能应用计划', async () => {
  await withTempDirectory(async (directory) => {
    const initial = createWorkflowState({ summary: '待重规划', tasks: tasks() }, 100)
    const replanning = requestWorkflowReplan(initial, { revisionId: 'revision-1', direction: '第一条方向' }, 110)
    const harness = await taskHarness(directory, { state: replanning, model: architectModel, role: 'architect' })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const oldIdentity = workflowMessageIdentity(harness, 'pi-init-workflow-replan')
    const status = await workflow.execute('replan-status', { action: 'status' }, undefined, undefined, harness.context)
    assert.deepEqual(
      identityFromText(status.content[0].text, '当前重规划身份 JSON（architect replan）：'),
      oldIdentity,
    )
    const params = {
      ...oldIdentity,
      action: 'replan',
      revisionId: 'revision-1',
      summary: '新计划',
      tasks: [{ id: 'replacement', task: '新任务', files: ['src/new.js'], acceptanceCriteria: ['完成'] }],
    }

    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: '重规划：追加第二条方向' })
    await assert.rejects(
      workflow.execute('stale-replan', params, undefined, undefined, harness.context),
      { code: 'WORKFLOW_ACTION_IDENTITY_STALE' },
    )
    await emitExtensionEvent(harness, 'agent_settled')
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-replan').length, 2)
    await emitExtensionEvent(harness, 'agent_settled')
    assert.equal(harness.sentMessages.filter(({ message }) => message.customType === 'pi-init-workflow-replan').length, 2)
    const currentIdentity = workflowMessageIdentity(harness, 'pi-init-workflow-replan')
    const replanPrompt = harness.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-replan').message.content
    assert.match(replanPrompt, /身份由运行时绑定/)
    assert.deepEqual(harness.sentMessages.findLast(({ message }) => message.customType === 'pi-init-workflow-replan').message.details, currentIdentity)
    await assert.rejects(
      workflow.execute('wrong-revision', {
        ...params,
        ...currentIdentity,
        revisionId: 'old-revision',
      }, undefined, undefined, harness.context),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_REPLAN_STALE')
        const diagnostic = JSON.parse(error.message.slice('[PI-INIT_WORKFLOW_ERROR] '.length))
        assert.deepEqual(diagnostic.mismatchedFields, ['revisionId'])
        assert.equal(diagnostic.expected.revisionId, currentIdentity.revisionId)
        assert.equal(diagnostic.received.revisionId, 'old-revision')
        return true
      },
    )
    const applied = await workflow.execute('current-replan', {
      ...params,
      ...currentIdentity,
    }, undefined, undefined, harness.context)
    assert.equal(applied.details.planVersion, 1)
    assert.equal(applied.details.plan.summary, '新计划')
    await assert.rejects(
      workflow.execute('duplicate-replan', params, undefined, undefined, harness.context),
      /没有等待应用的工作流重规划/,
    )
  })
})

test('自动重规划回执保留新身份及验收缺口，不重列历史任务', async () => {
  await withTempDirectory(async (directory) => {
    const planned = createWorkflowState({ summary: '原计划', tasks: [
      ...tasks(),
      { id: 'second', task: '旧任务', files: ['src'], acceptanceCriteria: ['完成'] },
    ] }, 100)
    const finished = completeWorkflowTask(startWorkflowTask(planned, 'first', 101), {
      ...completeParams({}),
      verification: [{ check: '联调', status: 'not-run', details: '缺少授权' }],
    }, 102)
    const state = requestWorkflowReplan(finished, { direction: '替换待办' }, 103)
    const harness = await taskHarness(directory, { state, model: architectModel, role: 'architect' })
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const applied = await workflow.execute('replan', {
      action: 'replan',
      ...workflowMessageIdentity(harness, 'pi-init-workflow-replan'),
      summary: '新计划',
      tasks: [{ id: 'replacement', task: '新任务', files: ['src'], acceptanceCriteria: ['完成'] }],
    }, undefined, undefined, harness.context)
    const text = applied.content[0].text
    assert.doesNotMatch(text, /新任务|执行第一项|第一项完成/)
    assert.match(text, /新计划将自动开始/)
    assert.match(text, /未执行.*缺少授权.*issueId=first:check:1/)
    assert.deepEqual(identityFromText(text, '当前基础动作身份 JSON（后续变更动作仍须满足状态限制）：'), applied.details.workflowPresentation.view.identity.action)
  })
})

test('真实模型消息可只提交业务结果，由运行时绑定派发身份完成任务', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const params = { action: 'complete', completionSummary: '真实完成', implementationRationale: '复用已确认方案', verification: [{ check: 'fixture check', status: 'passed', details: '定向验证实际通过' }] }
    const message = { role: 'assistant', content: [{ type: 'toolCall', id: 'runtime-bound-complete', name: 'task_workflow', arguments: params }] }
    await emitExtensionEvent(harness, 'before_provider_request')
    await emitExtensionEvent(harness, 'message_start', { message })
    await emitExtensionEvent(harness, 'message_end', { message })
    await harness.tools.find(tool => tool.name === 'task_workflow').execute('runtime-bound-complete', params, undefined, undefined, harness.context)
    const workflow = harness.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
    assert.equal(workflow.status, 'completed')
    assert.equal(workflow.tasks[0].completionSummary, '真实完成')
    assert.equal(params.workflowId, undefined)
  })
})

test('结果未知恢复不接受模型自签确认，用户重试命令仍可创建新 attempt', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    await emitExtensionEvent(harness, 'before_provider_request')
    await emitExtensionEvent(harness, 'message_start', { message: { role: 'assistant', content: [] } })
    await emitExtensionEvent(harness, 'session_shutdown')
    await emitExtensionEvent(harness, 'session_start', { reason: 'resume' })
    await harness.tools.find(tool => tool.name === 'switch_role').execute('confirm-role', { role: 'developer-test' }, undefined, undefined, harness.context)
    const workflow = harness.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
    assert.equal(workflow.tasks[0].outcomeUnknown, true)
    const params = { action: 'retry', workflowId: workflow.workflowId, planVersion: workflow.planVersion, sessionId: workflow.sessionId, recoveryGeneration: workflow.recoveryGeneration, taskId: 'first', confirmUnknownOutcome: true }
    const tool = harness.tools.find(tool => tool.name === 'task_workflow')
    for (const confirmUnknownOutcome of [true, 'true']) {
      const validated = validateToolArguments(tool, { name: tool.name, arguments: { ...params, confirmUnknownOutcome } })
      assert.equal(validated.confirmUnknownOutcome, true)
      await assert.rejects(tool.execute('self-authorized', validated, undefined, undefined, harness.context), /模型布尔值不构成用户授权/)
      assert.equal(harness.branch.findLast(entry => entry.customType === 'pi-init-workflow').data.tasks[0].outcomeUnknown, true)
    }
    await harness.commands.get('devflow').handler('workflow retry first --confirm-unknown-outcome', harness.context)
    const retried = harness.branch.findLast(entry => entry.customType === 'pi-init-workflow').data
    assert.equal(retried.status, 'running')
    assert.equal(retried.tasks[0].outcomeUnknown, undefined)
    assert.ok(retried.recoveryGeneration > workflow.recoveryGeneration)
  })
})

test('root completion yields to the report budget check and settles locally without a request prefix', async () => {
  await withTempDirectory(async (directory) => {
    const harness = await taskHarness(directory)
    const workflow = harness.tools.find(tool => tool.name === 'task_workflow')
    const result = await workflow.execute('final-complete', completeParams(workflowMessageIdentity(harness)), undefined, undefined, harness.context)
    assert.equal(result.details.status, 'completed')
    assert.equal(result.terminate, true)
    await emitExtensionEvent(harness, 'agent_settled')
    const report = harness.sentMessages.find(({ message }) => message.customType === 'pi-init-workflow-delivery-report')
    assert.ok(report)
    assert.equal(report.options.triggerTurn, false)
    assert.match(report.message.content, /第一项完成/)
    await emitExtensionEvent(harness, 'session_shutdown')
  })
})
