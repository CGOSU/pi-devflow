import assert from 'node:assert/strict'
import test from 'node:test'
import { getCurrentSystemMessage } from '@earendil-works/pi-ai'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import { prepareResponsesPrompt } from '../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js'
import { MODELS } from '../node_modules/@earendil-works/pi-ai/dist/models.generated.js'
import { stabilizeCompactionToolPrefix } from '../extensions/role/compaction-tool-prefix.ts'

const model = MODELS['openai-codex']['gpt-6.2-astra']
const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const user = content => ({ role: 'user', content, timestamp: 2 })

function responseInput(messages) {
  const { input, requestTools } = prepareResponsesPrompt(model, { messages: convertToLlm(messages) }, new Set([model.provider]), model.compat)
  assert.deepEqual(requestTools, [])
  return input
}

function fixture(change = { toolsAdded: [tool('grep')] }) {
  const session = SessionManager.inMemory()
  session.appendMessage({ role: 'system', content: 'Base', sections: { role: 'old' }, toolsAdded: [tool('read'), tool('switch_role')], timestamp: 1 })
  session.appendMessage(user('Task'))
  session.appendMessage({ role: 'system', content: '', sections: { role: 'current' }, timestamp: 3, ...change })
  const kept = session.appendMessage(user('Keep this'))
  const messages = () => session.buildSessionContext().messages
  const compact = () => session.appendCompaction('First summary', kept, 252000)
  function project(input = messages(), selected = model) {
    return stabilizeCompactionToolPrefix({ type: 'context_with_system', messages: input }, { model: selected, sessionManager: session })?.messages
  }
  return { session, messages, compact, project }
}

test('Pi 原生压缩后保留 Codex 首组工具声明，追加新增声明，沿用最新系统指令和压缩摘要', () => {
  const f = fixture()
  assert.equal(f.project(), undefined)
  const original = responseInput(f.messages())
  f.compact()
  const native = f.messages()
  const snapshot = structuredClone(native)
  assert.notDeepEqual(responseInput(native)[0], original[0])
  const projected = f.project(native)
  assert.deepEqual(native, snapshot)
  assert.deepEqual(getCurrentSystemMessage(projected), getCurrentSystemMessage(snapshot))
  assert.deepEqual(projected.filter(message => message.role !== 'system'), snapshot.slice(1))
  const input = responseInput(projected)
  assert.equal(JSON.stringify(input[0]), JSON.stringify(original[0]))
  const declarations = items => items.filter(item => item.type === 'additional_tools')
  assert.deepEqual(declarations(input), declarations(original))

  f.session.appendMessage(user('Follow up'))
  const followUp = responseInput(f.project())
  assert.deepEqual(followUp.slice(0, input.length), input)
  f.session.appendMessage({ role: 'system', content: '', toolsAdded: [tool('find')], timestamp: 5 })
  const kept = f.session.appendMessage(user('Follow up again'))
  const beforeSecond = responseInput(f.project())
  assert.deepEqual(beforeSecond.slice(0, followUp.length), followUp)
  f.session.appendCompaction('Second summary', kept, 255000)
  const second = f.project()
  assert.deepEqual(getCurrentSystemMessage(second), getCurrentSystemMessage(f.messages()))
  const secondInput = responseInput(second)
  assert.deepEqual(secondInput[0], original[0])
  assert.deepEqual(declarations(secondInput), declarations(beforeSecond))
  assert.deepEqual(declarations(secondInput).map(item => item.tools.map(tool => tool.name)), [['read', 'switch_role'], ['grep'], ['find']])
})

test('初始工具被移除、同名参数变化或顺序改变时不恢复历史声明', () => {
  const original = tool('switch_role')
  const changed = { ...original, parameters: { type: 'object', properties: { role: { type: 'string' } } } }
  for (const change of [
    { toolsRemoved: [original], toolsAdded: [tool('grep')] },
    { toolsAdded: [changed, tool('grep')] },
    { toolsRemoved: [tool('read')], toolsAdded: [tool('read'), tool('grep')] },
  ]) {
    const f = fixture(change)
    f.compact()
    assert.equal(f.project(), undefined)
  }
})

test('仅有压缩快照且缺少原始声明时不猜测首组工具', () => {
  const f = fixture()
  f.compact()
  const event = { type: 'context_with_system', messages: f.messages() }
  const sessionManager = { getBranch: () => f.session.getBranch().slice(-1) }
  assert.equal(stabilizeCompactionToolPrefix(event, { model, sessionManager }), undefined)
  sessionManager.getBranch = () => {
    throw new Error('unavailable')
  }
  assert.equal(stabilizeCompactionToolPrefix(event, { model, sessionManager }), undefined)
})

test('移除工具后以下一个原生快照为准，后续压缩只追加新声明', () => {
  const f = fixture({ toolsRemoved: [tool('switch_role')], toolsAdded: [tool('grep')] })
  f.compact()
  assert.equal(f.project(), undefined)
  const baseline = responseInput(f.messages())[0]
  f.session.appendMessage({ role: 'system', content: '', toolsAdded: [tool('find')], timestamp: 5 })
  const kept = f.session.appendMessage(user('Follow up'))
  f.session.appendCompaction('Next summary', kept, 255000)
  const input = responseInput(f.project())
  assert.deepEqual(input[0], baseline)
  assert.deepEqual(input.filter(item => item.type === 'additional_tools').map(item => item.tools.map(tool => tool.name)), [['read', 'grep'], ['find']])
})

test('当前请求的工具顺序与压缩快照不同则不覆盖当前请求', () => {
  const f = fixture()
  f.compact()
  const messages = structuredClone(f.messages())
  messages[0].toolsAdded.reverse()
  assert.equal(f.project(messages), undefined)
})

test('模型缺少增量工具或中途系统消息能力时沿用 Pi 原生压缩结果', () => {
  const f = fixture()
  f.compact()
  for (const capability of ['supportsMidConvoSystemMessages', 'supportsAdditionalTools']) {
    const selected = { ...model, compat: { ...model.compat, [capability]: false } }
    assert.equal(f.project(f.messages(), selected), undefined)
  }
})
