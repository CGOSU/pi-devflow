import assert from 'node:assert/strict'
import test from 'node:test'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { registerSourceCompaction } from '../extensions/session/source-compaction.ts'
import { withTempDirectory } from './support/temp-directory.js'

async function runCompaction(stopReason) {
  await withTempDirectory(async (cwd) => {
    const provider = fauxProvider()
    const model = provider.getModel()
    const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 40 } })
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      extensionFactories: [pi => pi.registerProvider(provider.provider), registerSourceCompaction],
    })
    await resourceLoader.reload()

    const sessionManager = SessionManager.create(cwd, cwd)
    const user = content => sessionManager.appendMessage({ role: 'user', content, timestamp: Date.now() })
    const source = 'export const oldSource = 1\n'.repeat(50)
    user('Preserve public API')
    const call = fauxToolCall('read', { path: 'example.ts' })
    sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: 'toolUse' }))
    const resultId = sessionManager.appendMessage({ role: 'toolResult', toolCallId: call.id, toolName: 'read', content: [fauxText(source)], isError: false, timestamp: Date.now() })
    sessionManager.appendMessage(fauxAssistantMessage('Inspection complete'))
    const tailId = user('recent message '.repeat(20))
    const last = fauxAssistantMessage('Ready')
    const input = model.contextWindow - 100
    sessionManager.appendMessage({ ...last, usage: { ...last.usage, input, totalTokens: input } })

    const { session } = await createAgentSession({ cwd, agentDir: cwd, model, sessionManager, settingsManager, resourceLoader, noTools: 'all' })
    try {
      const requests = []
      const reply = (context) => {
        requests.push(JSON.stringify(context.messages))
        return fauxAssistantMessage('Done', { stopReason: requests.length === 1 ? stopReason : 'stop' })
      }
      provider.setResponses([reply, reply])
      await session.prompt('Continue')

      assert.equal(requests.length, 2)
      assert.match(requests[0], /Preserve public API/)
      assert.match(requests[0], /example\.ts/)
      assert.ok(requests[0].includes(resultId))
      assert.doesNotMatch(requests[0], /oldSource|recent message/)
      assert.match(requests[1], /recent message/)
      const reopened = SessionManager.open(sessionManager.getSessionFile(), cwd)
      assert.equal(reopened.getEntry(resultId).message.content[0].text, source)
      const entry = reopened.getBranch().find(e => e.type === 'compaction')
      if (stopReason === 'length') {
        assert.equal(entry, undefined)
        assert.match(requests[1], /oldSource/)
        return
      }
      assert.doesNotMatch(requests[1], /oldSource/)
      assert.equal(entry.fromHook, false)
      assert.equal(entry.firstKeptEntryId, tailId)
      assert.deepEqual(entry.details.readFiles, ['example.ts'])
    }
    finally {
      session.dispose()
    }
  })
}

test('native threshold compaction sends a source reference and keeps the original and recent history', () => runCompaction('stop'))
test('an incomplete threshold summary leaves source in the next model request without retrying', () => runCompaction('length'))
