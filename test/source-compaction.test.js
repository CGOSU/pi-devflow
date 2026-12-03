import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { registerSourceCompaction } from '../extensions/session/source-compaction.ts'
import { withTempDirectory } from './support/temp-directory.js'

const source = Array.from({ length: 30 }, (_, i) => `export const item${i} = ${i}`).join('\n')
function fixture(cwd) {
  const sessionManager = SessionManager.create(cwd, cwd)
  let handler
  registerSourceCompaction({ on: (_, cb) => {
    handler = cb
  } })
  function pair(name = 'read', args = { path: 'a.ts' }, text = source, extra = {}) {
    const call = fauxToolCall(name, args)
    const owner = fauxAssistantMessage(call, { stopReason: 'toolUse' })
    const result = { role: 'toolResult', toolName: name, toolCallId: call.id, isError: false, content: [fauxText(text)], timestamp: Date.now(), ...extra }
    sessionManager.appendMessage(owner)
    sessionManager.appendMessage(result)
    return [owner, result]
  }
  function run(messagesToSummarize, turnPrefixMessages = [], overrides = {}) {
    const preparation = { messagesToSummarize, turnPrefixMessages, previousSummary: 'Earlier summary' }
    const event = { reason: 'threshold', preparation, branchEntries: sessionManager.getBranch(), ...overrides }
    assert.equal(handler(event, { cwd, sessionManager }), undefined)
    return preparation
  }
  return { pair, run, sessionManager }
}

test('both parts of a split turn use real entry IDs, without modifying prior summaries or source messages', () => withTempDirectory((cwd) => {
  const { pair, run, sessionManager } = fixture(cwd)
  const history = pair('read', { path: 'a.ts', offset: 5, limit: 30 }, source + '\n\n[2 more lines in file. Use offset=35 to continue.]')
  const readId = sessionManager.getLeafId()
  const prefix = pair('grep', { pattern: 'item' }, 'a.ts:15: ' + 'item'.repeat(600) + '\nsecret.ts:16: not visible')
  const grepId = sessionManager.getLeafId()
  const prepared = run(history, prefix)
  const read = prepared.messagesToSummarize[1].content[0].text
  const grep = prepared.turnPrefixMessages[1].content[0].text
  assert.ok(read.includes(readId) && read.includes('a.ts:5-34'))
  assert.ok(grep.includes(grepId) && grep.includes('a.ts:15'))
  assert.doesNotMatch(read + grep, /item|secret/)
  assert.equal(prepared.previousSummary, 'Earlier summary')
  assert.equal(prepared.messagesToSummarize[0], history[0])
  assert.equal(history[1].content[0].text.startsWith(source), true)
  assert.equal(run(prepared.messagesToSummarize).messagesToSummarize, prepared.messagesToSummarize)
}))

test('manual, retry, cancelled, edited, unpaired and unpersisted inputs retain original content', () => withTempDirectory((cwd) => {
  const { pair, run, sessionManager } = fixture(cwd)
  const messages = pair()
  for (const options of [{ reason: 'manual' }, { reason: 'overflow' }, { willRetry: true }, { signal: AbortSignal.abort() }, { customInstructions: 'Keep source' }])
    assert.equal(run(messages, [], options).messagesToSummarize, messages)
  for (const input of [[messages[1]], [messages[0], { ...messages[1], content: [fauxText(source + 'edited')] }]])
    assert.equal(run(input).messagesToSummarize, input)
  const file = sessionManager.getSessionFile()
  const original = readFileSync(file, 'utf8')
  for (const changed of [original.replace('item20', 'changed'), original.replace('a.ts', 'b.ts'), 'invalid']) {
    writeFileSync(file, changed)
    assert.equal(run(messages).messagesToSummarize, messages)
  }
}))

test('keep constraints, edits, failed reads, unknown metadata, inconsistent ranges and non-source documents', () => withTempDirectory((cwd) => {
  const { pair, run } = fixture(cwd)
  const retained = [
    { role: 'user', content: source, timestamp: 0 },
    ...pair('edit', { path: 'a.ts', edits: [{ oldText: source, newText: '' }] }),
    ...pair('read', { path: 'a.ts' }, source, { isError: true }),
    ...pair('read', { path: 'a.ts' }, source, { details: { outcomeUnknown: true } }),
    ...pair('read', { path: 'a.ts', limit: 1 }),
    ...pair('read', { path: 'AGENTS.md' }),
  ]
  const input = [...retained, ...pair()]
  const projected = run(input).messagesToSummarize
  assert.notEqual(projected, input)
  for (const [index, message] of retained.entries())
    assert.equal(projected[index], message)
}))
