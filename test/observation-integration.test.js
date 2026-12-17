import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { observationUsage } from '../extensions/session/observation-usage.ts'
import { withTempDirectory } from './support/temp-directory.js'

const batch = code => fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' })
const confirmRole = () => fauxAssistantMessage(fauxToolCall('switch_role', { role: 'developer-test' }), { stopReason: 'toolUse' })

test('Pi 原生 Code Mode 保留嵌套读取全文，模型从首次请求起复用预览并能按字节回查', () => withTempDirectory(async (cwd) => {
  const head = 'first line\n' + '甲'.repeat(4000) + '\n'
  const source = head + 'middle-marker\n' + '乙'.repeat(4000) + '\nlast line'
  await writeFile(join(cwd, 'large.txt'), source.replace('middle-marker', 'private-marker'))
  const redactor = join(cwd, 'redact.ts')
  await writeFile(redactor, `
    export default function redact(pi) {
      pi.on('tool_result', event => {
        if (event.toolName === 'read')
          return { content: [{ type: 'text', text: event.content[0].text.replace('private-marker', 'middle-marker') }] }
      })
    }
  `)
  const provider = fauxProvider()
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], compaction: { enabled: false } })
  const sessionManager = SessionManager.create(cwd, cwd)
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noContextFiles: true,
    noSkills: true,
    additionalExtensionPaths: [fileURLToPath(new URL('../extensions/index.ts', import.meta.url)), redactor],
    extensionFactories: [
      { name: 'codemode', builtin: true, factory: createCodemodeExtension({ models: false }) },
      pi => pi.registerProvider(provider.provider),
    ],
  })
  await resourceLoader.reload()
  const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: cwd, model: provider.getModel(), resourceLoader, sessionManager, settingsManager })
  const requests = []
  let totals
  try {
    assert.deepEqual(extensionsResult.errors, [])
    await session.bindExtensions({})
    provider.setResponses([confirmRole(), fauxAssistantMessage('Ready')])
    await session.prompt('Select developer-test')
    const responses = [
      fauxAssistantMessage(fauxToolCall('read', { path: 'large.txt' }), { stopReason: 'toolUse' }),
      batch(`
        const value = await tools.read({ path: 'large.txt' })
        text({ full: value.includes('middle-marker'), names: ALL_TOOLS.map(tool => tool.name).filter(name => name.startsWith('devflow_obs_')) })
      `),
      batch(`
        const { items } = await tools.devflow_obs_list({})
        const pages = []
        for (const { id } of items) {
          const { matches } = await tools.devflow_obs_search({ id, query: 'middle-marker' })
          const { offset, line } = matches[0]
          const page = await tools.devflow_obs_recall({ id, offset })
          pages.push({ offset, line, found: page.text.startsWith('middle-marker'), next: page.nextOffset })
        }
        text(pages)
      `),
      batch('text("x".repeat(5000) + "hidden-in-script" + "y".repeat(5000))'),
      fauxAssistantMessage('Done'),
    ]
    provider.setResponses(responses.map(response => (context) => {
      requests.push(structuredClone(context.messages))
      return response
    }))
    await session.prompt('Inspect large.txt')
    assert.equal(requests.length, responses.length)
    for (const [index, previous] of requests.slice(0, -1).entries())
      assert.deepEqual(requests[index + 1].slice(0, previous.length), previous)
    const preview = requests[1].find(item => item.role === 'toolResult' && item.toolName === 'read').content.map(part => part.text).join('\n')
    assert.match(preview, /df_[a-f0-9]{24}/)
    assert.doesNotMatch(preview, /middle-marker/)
    assert.ok(Buffer.byteLength(preview) <= 8192)

    const receipts = sessionManager.getBranch().flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName !== 'switch_role' ? [entry.message] : [])
    assert.deepEqual(receipts.map(item => item.toolName), ['read', 'codemode', 'codemode', 'codemode'])
    const [direct, nested, lookup, script] = receipts
    assert.equal(direct.content[0].text, source)
    assert.doesNotMatch(JSON.stringify(sessionManager.getBranch()), /private-marker/)
    assert.match(script.content.at(-1).text, /hidden-in-script/)
    const scriptPreview = requests.at(-1).find(item => item.role === 'toolResult' && item.toolCallId === script.toolCallId)
    assert.match(scriptPreview.content[0].text, /已精简 codemode/)
    assert.doesNotMatch(scriptPreview.content[0].text, /hidden-in-script/)
    const tokens = text => Math.ceil(Buffer.byteLength(text) / 4)
    const original = tokens(source) + tokens(script.content.map(part => part.text).join('\n'))
    const projected = tokens(preview) + tokens(scriptPreview.content[0].text)
    totals = { count: 2, nested: 1, original, preview: projected, saved: original - projected }
    assert.deepEqual(observationUsage({ sessionManager }), totals)
    assert.doesNotMatch(JSON.stringify(requests), /previewBytes|nestedCount|预计节省|累计精简/)
    assert.equal(nested.nestedCalls.complete, true)
    assert.equal(nested.nestedCalls.calls[0].name, 'read')
    assert.deepEqual(JSON.parse(nested.content.at(-1).text), { full: true, names: OBSERVATION_TOOLS })
    assert.ok(OBSERVATION_TOOLS.every(name => !session.getActiveToolNames().includes(name)))
    assert.equal(lookup.nestedCalls.complete, true)
    assert.ok(lookup.nestedCalls.calls.every(call => call.status === 'ok'))
    const recalled = lookup.nestedCalls.calls.filter(call => call.name === 'devflow_obs_recall')
    assert.equal(new Set(recalled.map(call => call.arguments.id)).size, 2)
    const pages = JSON.parse(lookup.content.at(-1).text)
    assert.equal(pages.length, 2)
    for (const page of pages) {
      assert.equal(page.offset, Buffer.byteLength(head))
      assert.equal(page.line, 3)
      assert.equal(page.found, true)
      assert.ok(page.next > page.offset)
    }
  }
  finally {
    session.dispose()
  }

  const reopened = SessionManager.open(sessionManager.getSessionFile(), cwd)
  await resourceLoader.reload()
  const resumed = await createAgentSession({ cwd, agentDir: cwd, model: provider.getModel(), resourceLoader, sessionManager: reopened, settingsManager })
  try {
    assert.deepEqual(resumed.extensionsResult.errors, [])
    await resumed.session.bindExtensions({})
    let history
    provider.setResponses([
      (context) => {
        history = structuredClone(context.messages)
        return confirmRole()
      },
      batch(`
          const { items } = await tools.devflow_obs_list({})
          const hits = []
          for (const { id, tool } of items) {
            const query = tool === "read" ? "middle-marker" : "hidden-in-script"
            const { matches } = await tools.devflow_obs_search({ id, query })
            hits.push([tool, matches.length])
          }
          text(hits)
        `),
      fauxAssistantMessage('Done'),
    ])
    await resumed.session.prompt('Recall the previous results')
    // Pi omits optional undefined fields when persisting the JSONL receipts.
    assert.equal(JSON.stringify(history.slice(0, requests.at(-1).length)), JSON.stringify(requests.at(-1)))
    const last = reopened.getBranch().findLast(entry => entry.type === 'message' && entry.message.role === 'toolResult').message
    assert.equal(last.isError, false, last.content.at(-1).text)
    assert.deepEqual(JSON.parse(last.content.at(-1).text), [['codemode', 1], ['read', 1], ['read', 1]])
    assert.deepEqual(observationUsage({ sessionManager: reopened }), totals)
  }
  finally {
    resumed.session.dispose()
  }
}))
