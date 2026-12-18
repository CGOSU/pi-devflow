import assert from 'node:assert/strict'
import test from 'node:test'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { completeWorkflowTask, startWorkflowTask, workflowHandoffIdentity } from '../src/workflow.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createRoleContextView } from '../extensions/role/role-context-view.ts'
import { createRoleContextPipeline } from '../extensions/role/role-context-pipeline.ts'
import { createWorkflowDelivery } from '../extensions/workflow/workflow-delivery.ts'
import { createWorkflowCompletionView } from '../extensions/workflow/workflow-completion-view.ts'
import { formatWorkflowCompletionText } from '../extensions/workflow/workflow-completion-renderer.ts'
import { registerWorkflowTool } from '../extensions/workflow/workflow-tool.ts'
import { createWorkflowState, markWorkflowTaskStarted } from './support/workflow-fixtures.js'
import { withTempDirectory } from './support/temp-directory.js'

for (const mode of ['append', 'local', 'mixed', 'queued', 'followUp']) {
  test('Pi final complete and settlement / ' + mode, () => withTempDirectory(async (cwd) => {
    const manager = SessionManager.inMemory(cwd)
    const state = createExtensionRuntimeState()
    const plan = createWorkflowState({
      summary: 'Check delivery',
      sessionId: manager.getSessionId(),
      tasks: [{ id: 'last', task: 'Finish', files: ['src'], acceptanceCriteria: ['Verified'] }],
    }, 1)
    const running = markWorkflowTaskStarted(startWorkflowTask(plan, 'last', 2), 'last', 3)
    state.workflowState = running
    state.activeRole = { role: 'developer-test' }
    manager.appendCustomMessageEntry('pi-init-workflow-task', 'Finish', false, workflowHandoffIdentity(running))
    const overBudget = mode === 'local' || mode === 'mixed'
    const model = { id: 'test', contextWindow: 64000, maxTokens: overBudget ? 63000 : 16000 }
    const provider = fauxProvider({ models: [model] })
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } })
    const settled = []
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      extensionFactories: [(pi) => {
        pi.registerProvider(provider.provider)
        pi.on('agent_start', (_event, ctx) => {
          state.currentContext = ctx
        })
        pi.on('agent_settled', event => settled.push(event.aborted))
        pi.on('tool_result', async (event) => {
          if (event.toolName === 'task_workflow' && mode === 'followUp')
            await session.followUp('Next question')
        })
        const view = createRoleContextView(state)
        createRoleContextPipeline(pi, state, { contextView: view.context })
        const delivery = createWorkflowDelivery(pi, state)
        registerWorkflowTool(pi, state, {
          prepareDelivery: delivery.prepare,
          isReportDisplayed: delivery.isReportDisplayed,
          roleRecovery: { guardToolCall() {} },
          userControl: { guardToolCall() {} },
          workflowBinding: { bind: (_id, input) => input },
          workflowActions: {
            runTaskWorkflowAction(params) {
              state.workflowState = completeWorkflowTask(running, params, 4)
              pi.appendEntry('pi-init-workflow', state.workflowState)
              if (mode === 'queued')
                pi.sendUserMessage('Next question', { deliverAs: 'steer' })
              const text = formatWorkflowCompletionText(createWorkflowCompletionView(state.workflowState, state.workflowState.tasks[0]))
              return { content: [{ type: 'text', text }], details: state.workflowState, terminate: false }
            },
          },
        })
      }],
    })
    await resourceLoader.reload()
    const { session } = await createAgentSession({ cwd, agentDir: cwd, model: provider.getModel(), sessionManager: manager, settingsManager, resourceLoader })
    try {
      const requests = []
      const complete = fauxToolCall('task_workflow', {
        action: 'complete',
        taskId: 'last',
        completionSummary: 'All done',
        implementationRationale: 'As requested',
        verification: [{ check: 'unit', status: 'passed', details: 'Passed' }],
      })
      // A non-terminating sibling makes Pi attempt another turn even when
      // complete sets terminate. It must not reach the provider over budget.
      const calls = mode === 'mixed' ? [fauxToolCall('read', { path: 'missing.txt' }), complete] : [complete]
      provider.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('Impact')].map(reply => (context) => {
        requests.push(structuredClone(context.messages))
        return reply
      }))
      await session.prompt('Preserve this constraint. '.repeat(200))
      const reports = manager.getBranch().filter(e => e.customType === 'pi-init-workflow-delivery-report')
      assert.equal(reports.length, 1)
      assert.match(reports[0].content, /All done/)
      assert.deepEqual(settled, [mode === 'mixed'])
      assert.equal(state.workflowState.status, 'completed')
      assert.equal(requests.length, overBudget ? 1 : 2)
      if (mode === 'append') {
        assert.deepEqual(requests[1].slice(0, requests[0].length), requests[0])
        assert.match(JSON.stringify(requests[1].at(-1)), /Report-only phase/)
      }
      if (mode === 'queued' || mode === 'followUp') {
        assert.match(JSON.stringify(requests[1].at(-1)), /Next question/)
        assert.doesNotMatch(JSON.stringify(requests[1]), /Report-only phase/)
      }
      if (mode === 'append' || mode === 'local') {
        for (const question of ['Next question', 'Another question']) {
          const previous = requests.at(-1)
          provider.setResponses([(context) => {
            requests.push(structuredClone(context.messages))
            return fauxAssistantMessage('Answered')
          }])
          await session.prompt(question)
          const current = requests.at(-1)
          assert.deepEqual(current.slice(0, previous.length), previous)
          assert.match(JSON.stringify(current.at(-1)), new RegExp(question))
          assert.doesNotMatch(JSON.stringify(current.slice(previous.length)), /Report-only phase/)
        }
        assert.equal(manager.getBranch().filter(e => e.customType === 'pi-init-workflow-delivery-report').length, 1)
      }
    }
    finally {
      session.dispose()
    }
  }))
}
