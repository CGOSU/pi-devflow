import assert from 'node:assert/strict'
import test from 'node:test'
import { getCurrentSystemMessage, getCurrentSystemPrompt } from '@earendil-works/pi-ai'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import { prepareResponsesPrompt } from '../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js'
import { MODELS } from '../node_modules/@earendil-works/pi-ai/dist/models.generated.js'
import { stabilizeCompactionToolPrefix } from '../extensions/role/compaction-tool-prefix.ts'
import { stabilizeSystemInstructionPrefix } from '../extensions/role/system-instruction-prefix.ts'

const model = MODELS['openai-codex']['gpt-6.2-astra']
const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const user = content => ({ role: 'user', content, timestamp: 2 })
const system = sections => ({ role: 'system', content: '', sections, timestamp: 1 })

function request(sessionManager) {
  const ctx = { model, sessionManager }
  const event = { type: 'context_with_system', messages: sessionManager.buildSessionContext().messages }
  const original = structuredClone(event.messages)
  const tools = stabilizeCompactionToolPrefix(event, ctx)?.messages ?? event.messages
  const { messages } = stabilizeSystemInstructionPrefix({ ...event, messages: tools }, ctx)
  assert.deepEqual(event.messages, original)
  assert.deepEqual(messages.slice(Object.keys(tools[0].sections).length), tools.slice(1))
  assert.deepEqual(getCurrentSystemMessage(messages), getCurrentSystemMessage(original))
  assert.equal(getCurrentSystemPrompt(messages), getCurrentSystemPrompt(original))
  return prepareResponsesPrompt(model, { messages: convertToLlm(messages) }, new Set([model.provider]), model.compat).input
}

test('压缩保留 Codex 工具和固定指令前缀，变动的项目说明、角色和删除项以当前快照为准', () => {
  const session = SessionManager.inMemory()
  const sections = {
    preamble: 'Base',
    tools: 'Tool guidance',
    rules: 'General rules',
    docs: 'Reference docs',
    project_context: 'Old project',
    pi_init_role_policy: 'Editing allowed',
    temporary: 'Obsolete instruction',
  }
  session.appendMessage({ ...system(sections), toolsAdded: [tool('read')] })
  session.appendMessage(user('Task'))
  const initial = request(session)
  const update = system({ project_context: 'Current project', pi_init_role_policy: 'Read only', temporary: null })
  session.appendMessage({ ...update, toolsAdded: [tool('grep')] })
  const kept = session.appendMessage(user('Keep'))
  const before = request(session)
  assert.deepEqual(before.slice(0, initial.length), initial)
  session.appendCompaction('First summary', kept, 260400)
  const after = request(session)
  assert.equal(JSON.stringify(after.slice(0, 5)), JSON.stringify(before.slice(0, 5)))
  assert.deepEqual(after.slice(1, 5).map(item => item.content.split('\n').at(-1)), ['Base', 'Tool guidance', 'General rules', 'Reference docs'])
  assert.match(after[5].content, /Current project/)
  assert.match(after[6].content, /Read only/)
  assert.doesNotMatch(JSON.stringify(after), /Old project|Editing allowed|Obsolete instruction|temporary/)
  assert.deepEqual(after.filter(item => item.type === 'additional_tools').map(item => item.tools.map(t => t.name)), [['read'], ['grep']])

  session.appendMessage(user('Follow up'))
  const followUp = request(session)
  assert.deepEqual(followUp.slice(0, after.length), after)
  session.appendMessage({ ...system({ rules: 'No search', pi_init_role_policy: null }), toolsRemoved: [{ name: 'grep' }] })
  const next = session.appendMessage(user('Next'))
  session.appendCompaction('Next summary', next, 260400)
  const second = request(session)
  assert.deepEqual(second.slice(0, 3), after.slice(0, 3))
  assert.match(second[3].content, /No search/)
  assert.doesNotMatch(JSON.stringify(second), /General rules|Read only|pi_init_role_policy|grep/)
})

test('无分区、强制提示、非 Codex 或不支持中途系统消息时保留原请求', () => {
  const head = system({ preamble: 'Base', rules: 'Rules' })
  const project = (message, selected = model) => stabilizeSystemInstructionPrefix({ type: 'context_with_system', messages: [message] }, { model: selected })
  assert.equal(project({ ...head, content: 'Forced prompt' }), undefined)
  assert.equal(project(system(undefined)), undefined)
  assert.equal(project(system({ rules: 'Rules' })), undefined)
  assert.equal(project(system({ rules: 'Rules', preamble: 'Base' })), undefined)
  assert.equal(project(system({ preamble: 'Base', rules: null })), undefined)
  assert.equal(project(system({ preamble: '', rules: 'Rules' })), undefined)
  assert.equal(project(head, { ...model, api: 'openai-responses' }), undefined)
  assert.equal(project(head, { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: false } }), undefined)
})
