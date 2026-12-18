import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeContext } from '@earendil-works/pi-ai'
import { convertToLlm, ExtensionRunner } from '@earendil-works/pi-coding-agent'
import { convertResponsesMessages, prepareResponsesPrompt } from '../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js'
import { MODELS } from '../node_modules/@earendil-works/pi-ai/dist/models.generated.js'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'
import { initialSameModelEffort, inspectProjectedContext, normalizeCodexEffortPayload } from '../extensions/role/codex-effort-baseline.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createRoleContextView } from '../extensions/role/role-context-view.ts'
import { blockWorkflowTask, createWorkflowState, retryWorkflowTask, startWorkflowTask, workflowHandoffIdentity } from '../src/workflow.ts'

const codexProviders = new Set(['openai', 'openai-codex', 'opencode'])

function buildCodexBody(model, messages, effort) {
  const llm = convertToLlm(messages)
  const { input, requestTools, requestEffortBaseline } = prepareResponsesPrompt(model, { messages: llm }, codexProviders, {
    supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
    supportsAdditionalTools: model.compat?.supportsAdditionalTools ?? false,
    supportsToolSearch: model.compat?.supportsToolSearch ?? false,
    toolOptions: {
      strict: null,
      supportsStrictMode: model.compat?.supportsStrictMode ?? true,
      supportsOpenAIGrammarTools: model.compat?.supportsOpenAIGrammarTools ?? false,
    },
    configurationUpdateEffort: effort,
    effortBaseline: 'initial',
  })
  return {
    model: model.id,
    store: false,
    stream: true,
    input,
    ...(requestTools.length > 0 ? { tools: requestTools } : {}),
    reasoning: { effort: requestEffortBaseline ?? effort, summary: 'auto' },
  }
}

function webSocketDelta(model, previousBody, previousAssistant, currentBody) {
  const { input: _prevInput, ...prevRest } = previousBody
  const { input: _currInput, ...currRest } = currentBody
  if (JSON.stringify(prevRest) !== JSON.stringify(currRest))
    return { matched: false, reason: 'body-fields-changed' }
  const responseItems = convertResponsesMessages(model, normalizeContext({ messages: [previousAssistant] }), codexProviders, {})
    .filter(item => item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output')
  const baseline = [...previousBody.input, ...responseItems]
  if (currentBody.input.length < baseline.length)
    return { matched: false, reason: 'input-shortened' }
  const prefix = currentBody.input.slice(0, baseline.length)
  if (JSON.stringify(prefix) !== JSON.stringify(baseline))
    return { matched: false, reason: 'prefix-changed' }
  return { matched: true, delta: currentBody.input.slice(baseline.length) }
}

function createRunnerForHarness(harness) {
  const runner = new ExtensionRunner(
    [{ path: 'pi-devflow', handlers: harness.handlers }],
    {},
    harness.context.cwd,
    harness.context.sessionManager,
    {},
  )
  runner.createContext = () => harness.context
  return runner
}

test('同角色交接保留规划与执行前缀、Codex 初始 effort 基线和任务内调档 WebSocket 增量', async () => {
  await withTempDirectory(async (cwd) => {
    const model = MODELS['openai-codex']['gpt-6.2-astra']
    assert.ok(model)
    await mkdir(join(cwd, '.pi'), { recursive: true })
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 3,
      modelStrategy: 'auto',
      workflowMode: 'on',
      autoModel: {
        provider: model.provider,
        model: model.id,
        minThinkingLevel: 'low',
        maxThinkingLevel: 'max',
        initialThinkingLevel: 'medium',
      },
      roleModels: {},
    }))

    const branch = []
    const harness = createExtensionHarness(branch, {
      cwd,
      trusted: true,
      deferSendMessagePersistence: true,
      model,
      availableModels: [model],
      thinkingLevel: 'max',
    })
    const runner = createRunnerForHarness(harness)
    await emitExtensionEvent(harness, 'session_start', { reason: 'startup' })

    const switchRole = harness.tools.find(tool => tool.name === 'switch_role')
    const workflowTool = harness.tools.find(tool => tool.name === 'task_workflow')
    await switchRole.execute('s-arch', { role: 'architect' }, undefined, undefined, harness.context)

    const transcript = [
      {
        role: 'system',
        content: 'Stable instructions',
        sections: { base: '1' },
        toolsAdded: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
        timestamp: 1,
      },
      { role: 'user', content: 'Implement two sequential tasks', timestamp: 2 },
    ]
    const pushTranscript = (message) => {
      transcript.push(message)
      if (message.role !== 'custom') {
        branch.push({ id: `m-${branch.length + 1}`, type: 'message', message })
      }
    }

    // Architect Turn (max): creates a 2-task plan
    const archContext = await runner.emitContext(transcript)
    const archBody = await runner.emitBeforeProviderRequest(buildCodexBody(model, archContext, 'max'))
    assert.equal(archBody.reasoning.effort, 'max')

    const planResult = await workflowTool.execute('call_plan|fc_plan', {
      action: 'plan',
      summary: 'Two sequential tasks',
      tasks: [
        { id: 'task-1', role: 'developer-test', task: 'Implement core module', files: ['src/a.ts'], acceptanceCriteria: ['Done 1'] },
        { id: 'task-2', role: 'developer-test', task: 'Update caller module', dependsOn: ['task-1'], files: ['src/b.ts'], acceptanceCriteria: ['Done 2'] },
      ],
    }, undefined, undefined, harness.context)
    const archAssistant = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      providerThinkingLevel: 'max',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_arch', summary: [] }) },
        { type: 'toolCall', id: 'call_plan|fc_plan', name: 'task_workflow', arguments: { action: 'plan' } },
      ],
      timestamp: 3,
    }
    pushTranscript(archAssistant)
    pushTranscript({
      role: 'toolResult',
      toolCallId: 'call_plan|fc_plan',
      toolName: 'task_workflow',
      content: planResult.content,
      isError: false,
      timestamp: 4,
    })

    // Dispatch Task 1 (developer-test, initialThinkingLevel = medium)
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    const task1Handoff = harness.sentMessages.at(-1).message
    transcript.push({ role: 'custom', ...task1Handoff, timestamp: 5 })
    await emitExtensionEvent(harness, 'agent_start')
    await emitExtensionEvent(harness, 'message_start', { message: { role: 'custom', ...task1Handoff } })
    harness.persistSentMessage(task1Handoff)

    // Option B2: Task 1 retains architect planning prefix append-only -> WS delta matches archBody!
    const task1Turn1Context = await runner.emitContext(transcript)
    const task1Turn1Body = await runner.emitBeforeProviderRequest(buildCodexBody(model, task1Turn1Context, harness.getThinkingLevel()))
    assert.equal(task1Turn1Body.reasoning.effort, 'max')
    const archToTask1Delta = webSocketDelta(model, archBody, archAssistant, task1Turn1Body)
    assert.equal(archToTask1Delta.matched, true, `expected planning -> first task WS continuation, got ${archToTask1Delta.reason}`)

    // Finish Task 1 at medium. Its full exchange should survive the next dispatch.
    const complete1 = await workflowTool.execute('call_c1|fc_c1', {
      ...task1Handoff.details,
      action: 'complete',
      completionSummary: 'Core implemented',
      implementationRationale: 'Direct change',
      verification: [{ check: 'unit', status: 'passed', details: 'passed' }],
    }, undefined, undefined, harness.context)
    const task1Assistant = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      providerThinkingLevel: 'medium',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'call_c1|fc_c1', name: 'task_workflow', arguments: { action: 'complete' } }],
      timestamp: 6,
    }
    pushTranscript(task1Assistant)
    pushTranscript({
      role: 'toolResult',
      toolCallId: 'call_c1|fc_c1',
      toolName: 'task_workflow',
      content: complete1.content,
      isError: false,
      timestamp: 7,
    })

    // Dispatch Task 2 to the same role at medium.
    await emitExtensionEvent(harness, 'agent_end')
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    const task2Handoff = harness.sentMessages.at(-1).message
    pushTranscript({ role: 'system', content: '', sections: { pi_init_runtime: 'Running second task' }, timestamp: 8 })
    transcript.push({ role: 'custom', ...task2Handoff, timestamp: 8 })
    await emitExtensionEvent(harness, 'agent_start')
    await emitExtensionEvent(harness, 'message_start', { message: { role: 'custom', ...task2Handoff } })
    harness.persistSentMessage(task2Handoff)

    const task2Turn1Context = await runner.emitContext(transcript)
    const task2Turn1Body = await runner.emitBeforeProviderRequest(buildCodexBody(model, task2Turn1Context, harness.getThinkingLevel()))
    assert.equal(task2Turn1Body.reasoning.effort, 'max', 'top-level effort must stay pinned to branch initial effort across same-role handoffs')
    const taskDelta = webSocketDelta(model, task1Turn1Body, task1Assistant, task2Turn1Body)
    assert.equal(taskDelta.matched, true, `expected same-role WS continuation, got ${taskDelta.reason}`)
    assert.ok(taskDelta.delta.some(item => item.type === 'function_call_output' && item.call_id === 'call_c1'))
    assert.deepEqual(task2Turn1Body.input.filter(item => item.type === 'configuration_update'), [{ type: 'configuration_update', reasoning: { effort: 'medium' } }])

    // Inside Task 2: switch thinkingLevel from medium -> high via switch_role
    const assessHigh = await switchRole.execute('call_high|fc_high', {
      role: 'developer-test',
      thinkingLevel: 'high',
      reason: 'Cross-module boundary in Task 2',
    }, undefined, undefined, harness.context)
    assert.equal(assessHigh.details.ok, true)
    const task2Reply1 = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      providerThinkingLevel: 'medium',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_t2_1', summary: [] }) },
        { type: 'toolCall', id: 'call_high|fc_high', name: 'switch_role', arguments: { role: 'developer-test', thinkingLevel: 'high' } },
      ],
      timestamp: 9,
    }
    pushTranscript(task2Reply1)
    pushTranscript({
      role: 'toolResult',
      toolCallId: 'call_high|fc_high',
      toolName: 'switch_role',
      content: assessHigh.content,
      isError: false,
      timestamp: 10,
    })

    const task2Turn2Context = await runner.emitContext(transcript)
    const task2Turn2Body = await runner.emitBeforeProviderRequest(buildCodexBody(model, task2Turn2Context, harness.getThinkingLevel()))
    assert.equal(task2Turn2Body.reasoning.effort, 'max')
    const inTaskDelta = webSocketDelta(model, task2Turn1Body, task2Reply1, task2Turn2Body)
    assert.equal(inTaskDelta.matched, true, `expected in-task thinking switch WS continuation, got ${inTaskDelta.reason}`)
    assert.deepEqual(inTaskDelta.delta.at(-1), { type: 'configuration_update', reasoning: { effort: 'high' } })

    // The same request prefix survives delivery and the next user turn.
    const completeId = 'call_c2|fc_c2'
    const completion = {
      ...task2Reply1,
      providerThinkingLevel: 'high',
      content: [{ type: 'toolCall', id: completeId, name: 'task_workflow', arguments: { action: 'complete' } }],
      timestamp: 11,
    }
    pushTranscript(completion)
    await emitExtensionEvent(harness, 'message_end', { message: completion })
    const complete2 = await workflowTool.execute(completeId, {
      ...task2Handoff.details,
      action: 'complete',
      completionSummary: 'Caller updated',
      implementationRationale: 'Use the new interface',
      verification: [{ check: 'unit', status: 'passed', details: 'passed' }],
    }, undefined, undefined, harness.context)
    const snapshot = branch.findLast(entry => entry.customType === 'pi-init-workflow')
    assert.equal(snapshot.data.status, 'completed')
    assert.equal(complete2.terminate, true)
    snapshot.id = 'completed-workflow'
    pushTranscript({ role: 'toolResult', toolCallId: completeId, toolName: 'task_workflow', content: complete2.content, details: complete2.details, isError: false, timestamp: 12 })
    const reportContext = await runner.emitContext(transcript)
    assert.deepEqual(reportContext.slice(0, task2Turn2Context.length), task2Turn2Context)
    assert.equal(reportContext.at(-1).customType, 'pi-init-workflow-delivery-basis')
    assert.equal(reportContext.at(-2).role, 'system')
    assert.match(reportContext.at(-2).sections.pi_init_runtime, /无活动工作流/)
    const reportBody = await runner.emitBeforeProviderRequest(buildCodexBody(model, reportContext, 'high'))
    const reportDelta = webSocketDelta(model, task2Turn2Body, completion, reportBody)
    assert.equal(reportDelta.matched, true, `expected completion WS continuation, got ${reportDelta.reason}`)
    assert.equal(reportDelta.delta[0].type, 'function_call_output')
    assert.equal(reportDelta.delta[0].call_id, 'call_c2')
    assert.equal(harness.aborts.length, 0)
    const answer = {
      ...completion,
      stopReason: 'stop',
      content: [{ type: 'text', text: 'Both tasks completed', textSignature: JSON.stringify({ v: 1, id: 'msg_report', phase: 'final_answer' }) }],
      timestamp: 13,
    }
    pushTranscript(answer)
    await emitExtensionEvent(harness, 'message_end', { message: answer })
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: 'What changed?' })
    await emitExtensionEvent(harness, 'before_agent_start')
    await emitExtensionEvent(harness, 'agent_start')
    pushTranscript({ role: 'system', content: '', sections: { pi_init_runtime: 'Current run' }, timestamp: 14 })
    pushTranscript({ role: 'user', content: 'What changed?', timestamp: 15 })
    const followContext = await runner.emitContext(transcript)
    const followBody = await runner.emitBeforeProviderRequest(buildCodexBody(model, followContext, 'high'))
    assert.equal(followBody.reasoning.effort, reportBody.reasoning.effort)
    for (const id of ['call_c1', 'call_c2']) {
      assert.ok(followBody.input.some(item => item.type === 'function_call_output' && item.call_id === id))
    }
    assert.deepEqual(followContext.slice(0, reportContext.length), reportContext)
    const followDelta = webSocketDelta(model, reportBody, answer, followBody)
    assert.equal(followDelta.matched, true, `expected follow-up WS continuation, got ${followDelta.reason}`)
    assert.doesNotMatch(JSON.stringify(followDelta.delta), /Report-only phase/)
    assert.equal(followContext.filter(message => message.customType === 'pi-init-workflow-task').length, 2)
    assert.equal(followContext.filter(message => message.customType === 'pi-init-workflow-delivery-basis').length, 1)
    assert.equal(followContext.findLast(message => message.role === 'user').content, 'What changed?')
    assert.equal(await emitExtensionEvent(harness, 'tool_call', { toolName: 'read', input: { path: 'README.md' }, toolCallId: 'read-next' }), undefined)

    await emitExtensionEvent(harness, 'session_shutdown')
  })
})

test('同模型仅调整推理强度时不改写 pi_init_execution 与 pi_init_auto_model 系统指令段', async () => {
  await withTempDirectory(async (cwd) => {
    const model = MODELS['openai-codex']['gpt-6.2-astra']
    await mkdir(join(cwd, '.pi'), { recursive: true })
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 3,
      modelStrategy: 'auto',
      autoModel: {
        provider: model.provider,
        model: model.id,
        minThinkingLevel: 'low',
        maxThinkingLevel: 'max',
        initialThinkingLevel: 'medium',
      },
      roleModels: {},
    }))

    const harness = createExtensionHarness([], {
      cwd,
      trusted: true,
      model,
      availableModels: [model],
      thinkingLevel: 'medium',
    })
    await emitExtensionEvent(harness, 'session_start', { reason: 'startup' })
    const switchRole = harness.tools.find(tool => tool.name === 'switch_role')
    await switchRole.execute('confirm', { role: 'developer-test', thinkingLevel: 'medium', reason: 'Initial phase' }, undefined, undefined, harness.context)

    const captureSections = async () => {
      const event = { messageType: 'user', prompt: 'Continue', systemPromptOptions: { sections: {} } }
      await emitExtensionEvent(harness, 'before_agent_start', event)
      return structuredClone(event.systemPromptOptions.sections)
    }

    const mediumSections = await captureSections()
    await switchRole.execute('raise', { role: 'developer-test', thinkingLevel: 'high', reason: 'Complex recovery boundary' }, undefined, undefined, harness.context)
    const highSections = await captureSections()

    assert.deepEqual(highSections, mediumSections)
    assert.doesNotMatch(highSections.pi_init_execution, /medium|high|max|low/)
    await emitExtensionEvent(harness, 'session_shutdown')
  })
})

test('roles 策略下手动切换强度保持当前已确认职责与工作流授权，同角色同模型恢复调档不额外中断回合', async () => {
  await withTempDirectory(async (cwd) => {
    const model = MODELS['openai-codex']['gpt-6.2-astra']
    await mkdir(join(cwd, '.pi'), { recursive: true })
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 3,
      modelStrategy: 'roles',
      workflowMode: 'on',
      roleModels: {
        'architect': { provider: model.provider, model: model.id, thinkingLevel: 'max' },
        'developer-test': { provider: model.provider, model: model.id, thinkingLevel: 'medium' },
      },
    }))

    const branch = []
    const harness = createExtensionHarness(branch, {
      cwd,
      trusted: true,
      model,
      availableModels: [model],
      thinkingLevel: 'max',
    })
    await emitExtensionEvent(harness, 'session_start', { reason: 'startup' })
    const switchRole = harness.tools.find(tool => tool.name === 'switch_role')
    const workflowTool = harness.tools.find(tool => tool.name === 'task_workflow')

    await workflowTool.execute('plan', {
      action: 'plan',
      summary: 'Manual thinking switch during roles workflow',
      tasks: [{ id: 'task-1', role: 'developer-test', task: 'Implement fix', files: ['src/fix.ts'], acceptanceCriteria: ['Pass'] }],
    }, undefined, undefined, harness.context)
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    const handoff = harness.sentMessages.at(-1).message
    await emitExtensionEvent(harness, 'agent_start')
    await emitExtensionEvent(harness, 'message_start', { message: { role: 'custom', ...handoff } })
    assert.equal(harness.getThinkingLevel(), 'medium')

    // User manually presses Shift+Tab to raise thinking level from medium -> high
    harness.setThinkingLevel('high')
    await emitExtensionEvent(harness, 'thinking_level_select', { level: 'high', previousLevel: 'medium' })

    const startEvent = { messageType: 'user', prompt: 'Continue', systemPromptOptions: { sections: {} } }
    await emitExtensionEvent(harness, 'before_agent_start', startEvent)
    assert.match(startEvent.systemPromptOptions.sections.pi_init_runtime, /当前职责：开发测试/)
    assert.doesNotMatch(startEvent.systemPromptOptions.sections.pi_init_runtime, /未确认/)

    const complete = await workflowTool.execute('complete-1', {
      ...handoff.details,
      action: 'complete',
      completionSummary: 'Completed under manual high thinking level',
      implementationRationale: 'Preserved user manual thinking override',
      verification: [{ check: 'unit', status: 'passed', details: 'ok' }],
    }, undefined, undefined, harness.context)
    assert.notEqual(complete.details?.ok, false)

    // Switch to Auto strategy and verify same-role same-model recovery confirmation with new thinkingLevel stays in-run
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 3,
      modelStrategy: 'auto',
      autoModel: {
        provider: model.provider,
        model: model.id,
        minThinkingLevel: 'low',
        maxThinkingLevel: 'max',
        initialThinkingLevel: 'medium',
      },
      roleModels: {},
    }))
    await emitExtensionEvent(harness, 'agent_end')
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    await emitExtensionEvent(harness, 'session_start', { reason: 'reload' })
    // Establish active role before compaction triggers roleRecoveryPending
    await switchRole.execute('confirm-dev', { role: 'developer-test', thinkingLevel: 'medium', reason: 'Base' }, undefined, undefined, harness.context)
    await harness.completeCompaction({ reason: 'threshold' })
    await emitExtensionEvent(harness, 'agent_start')

    const priorHandoffs = harness.sentMessages.filter(item => item.message.customType === 'pi-init-role-handoff').length
    const recovered = await switchRole.execute('recover-with-high', {
      role: 'developer-test',
      thinkingLevel: 'high',
      reason: 'Resume after compaction at higher strength',
    }, undefined, undefined, harness.context)
    assert.notEqual(recovered.terminate, true, 'same-role same-model recovery confirmation with new strength must not terminate the run')
    await emitExtensionEvent(harness, 'agent_end')
    await emitExtensionEvent(harness, 'agent_settled', { aborted: false })
    assert.equal(harness.sentMessages.filter(item => item.message.customType === 'pi-init-role-handoff').length, priorHandoffs)

    await emitExtensionEvent(harness, 'session_shutdown')
  })
})

test('Codex effort 基线归一化跳过失败助手、跨模型前导项精确插位，并对异常载荷与不支持模型安全放行', async () => {
  const astra = MODELS['openai-codex']['gpt-6.2-astra']
  const luna = MODELS['openai-codex']['gpt-5.6-luna']

  const abortedMax = {
    role: 'assistant',
    api: astra.api,
    provider: astra.provider,
    model: astra.id,
    providerThinkingLevel: 'max',
    stopReason: 'aborted',
    content: [{ type: 'text', text: 'partial aborted' }],
    timestamp: 1,
  }
  const firstValidHigh = {
    role: 'assistant',
    api: astra.api,
    provider: astra.provider,
    model: astra.id,
    providerThinkingLevel: 'high',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'valid baseline' }],
    timestamp: 2,
  }
  assert.equal(initialSameModelEffort([abortedMax, firstValidHigh], astra), 'high')

  const foreignAssistant = {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-opus-5',
    providerThinkingLevel: 'max',
    stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: 'ignored foreign thinking', thinkingSignature: 'sig_foreign' },
      { type: 'text', text: 'foreign inspection' },
      { type: 'toolCall', id: 'foreign_call', name: 'read', arguments: { path: 'a.ts' } },
    ],
    timestamp: 3,
  }
  const foreignResult = {
    role: 'toolResult',
    toolCallId: 'foreign_call',
    toolName: 'read',
    content: [{ type: 'text', text: 'content' }],
    isError: false,
    timestamp: 4,
  }
  const sameModelMedium = {
    role: 'assistant',
    api: astra.api,
    provider: astra.provider,
    model: astra.id,
    providerThinkingLevel: 'medium',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'astra reply' }],
    timestamp: 5,
  }
  const projectedMessages = [{ role: 'user', content: 'start', timestamp: 0 }, foreignAssistant, foreignResult, sameModelMedium]
  const inspection = inspectProjectedContext(projectedMessages, astra)
  assert.deepEqual(inspection, {
    hasSameModelAssistant: true,
    firstProjectedEffort: 'medium',
    precedingAssistantItems: 2,
  })

  const rawBody = buildCodexBody(astra, projectedMessages, 'low')
  assert.equal(rawBody.reasoning.effort, 'medium')
  const normalized = normalizeCodexEffortPayload(rawBody, 'high', inspection)
  assert.ok(normalized)
  assert.equal(normalized.reasoning.effort, 'high')
  const astraMsgIdx = normalized.input.findIndex(item => item.type === 'message' && item.content?.[0]?.text === 'astra reply')
  assert.ok(astraMsgIdx > 0)
  assert.deepEqual(normalized.input[astraMsgIdx - 1], { type: 'configuration_update', reasoning: { effort: 'medium' } })

  // Downstream unexpected mutation to payload.reasoning.effort fails open without guessing
  assert.equal(normalizeCodexEffortPayload({ ...rawBody, reasoning: { effort: 'low' } }, 'high', inspection), undefined)

  // Non-supportsMidConvoEffort models (e.g. gpt-5.6-luna) are never modified
  await withTempDirectory(async (cwd) => {
    const harness = createExtensionHarness([], {
      cwd,
      trusted: true,
      model: luna,
      availableModels: [luna],
      thinkingLevel: 'high',
    })
    const runner = createRunnerForHarness(harness)
    const lunaMessages = [
      { role: 'user', content: 'hi', timestamp: 1 },
      { role: 'assistant', api: luna.api, provider: luna.provider, model: luna.id, providerThinkingLevel: 'high', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    ]
    await runner.emitContext(lunaMessages)
    const untouchedPayload = { model: luna.id, input: [], reasoning: { effort: 'medium' } }
    const out = await runner.emitBeforeProviderRequest(untouchedPayload)
    assert.equal(out, untouchedPayload)
    await emitExtensionEvent(harness, 'session_shutdown')
  })
})

test('跨模型规划或首任务重试时不保留规划前缀，继续执行物理隔离', () => {
  const astra = MODELS['openai-codex']['gpt-6.2-astra']
  const luna = MODELS['openai-codex']['gpt-5.6-luna']

  for (const mode of ['different-model', 'retry-attempt']) {
    const state = createExtensionRuntimeState()
    state.activeRole = { role: 'developer-test', provider: astra.provider, model: astra.id, thinkingLevel: 'medium' }
    let workflow = createWorkflowState({
      summary: 'Boundary check',
      sessionId: 'test-session',
      tasks: [
        { id: 'task-1', role: 'developer-test', task: 'First', files: ['src/a.ts'], acceptanceCriteria: ['Done'] },
        { id: 'task-2', role: 'developer-test', task: 'Second', dependsOn: ['task-1'], files: ['src/b.ts'], acceptanceCriteria: ['Done'] },
      ],
    }, 1)
    workflow = startWorkflowTask(workflow, 'task-1', 2)
    if (mode === 'retry-attempt') {
      workflow = blockWorkflowTask(workflow, { taskId: 'task-1', reason: 'Temporary blocker' }, 3)
      workflow = retryWorkflowTask(workflow, 'task-1', 4)
      workflow = startWorkflowTask(workflow, 'task-1', 5)
    }
    workflow.handoff = { ...workflow.handoff, phase: 'executing' }
    state.workflowState = workflow

    const identity = workflowHandoffIdentity(workflow)
    const harness = createExtensionHarness(
      [{ type: 'custom_message', customType: 'pi-init-workflow-task', details: identity }],
      { sessionId: 'test-session', model: astra, availableModels: [astra, luna] },
    )
    const planningModel = mode === 'different-model' ? luna : astra
    const planningChat = {
      role: 'assistant',
      api: planningModel.api,
      provider: planningModel.provider,
      model: planningModel.id,
      stopReason: 'stop',
      content: [{ type: 'text', text: 'Planning discussion to isolate' }],
      timestamp: 1,
    }
    const messages = [
      { role: 'user', content: 'Goal', timestamp: 0 },
      planningChat,
      { role: 'custom', customType: 'pi-init-workflow-task', content: 'Task 1', details: identity, timestamp: 3 },
    ]
    const projected = createRoleContextView(state).context({ type: 'context', messages }, harness.context)
    assert.ok(projected?.messages, mode)
    assert.equal(projected.messages.includes(planningChat), false, mode)
  }
})
