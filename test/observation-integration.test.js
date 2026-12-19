import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai'
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { observationUsage } from '../extensions/session/observation-usage.ts'
import { withTempDirectory } from './support/temp-directory.js'

const batch = code => fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' })
const confirmRole = () => fauxAssistantMessage(fauxToolCall('switch_role', { role: 'developer-test' }), { stopReason: 'toolUse' })

function fixture(cwd, extensions = []) {
  const provider = fauxProvider()
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], compaction: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noContextFiles: true,
    noSkills: true,
    additionalExtensionPaths: [fileURLToPath(new URL('../extensions/index.ts', import.meta.url)), ...extensions],
    extensionFactories: [
      { name: 'codemode', builtin: true, factory: createCodemodeExtension({ models: false }) },
      pi => pi.registerProvider(provider.provider),
    ],
  })
  async function open(sessionManager, options = {}) {
    await resourceLoader.reload()
    const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: cwd, model: provider.getModel(), resourceLoader, sessionManager, settingsManager, ...options })
    assert.deepEqual(extensionsResult.errors, [])
    await session.bindExtensions({})
    return session
  }
  return { provider, open }
}

async function inspect(session, provider, responses) {
  const requests = []
  provider.setResponses([confirmRole(), fauxAssistantMessage('Ready')])
  await session.prompt('Select developer-test')
  provider.setResponses(responses.map(response => (context) => {
    requests.push(structuredClone(context.messages))
    return typeof response === 'function' ? response(context.messages) : response
  }))
  await session.prompt('Inspect large.txt')
  assert.equal(requests.length, responses.length, session.messages.at(-1)?.errorMessage)
  for (const [index, previous] of requests.slice(0, -1).entries())
    assert.deepEqual(requests[index + 1].slice(0, previous.length), previous)
  assert.doesNotMatch(JSON.stringify(requests), /previewBytes|nestedCount|预计节省|累计精简/)
  return requests
}

function resultText(messages, name) {
  return messages.findLast(item => item.role === 'toolResult' && item.toolName === name).content.map(part => part.text).join('\n')
}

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
  const { open, provider } = fixture(cwd, [redactor])
  const sessionManager = SessionManager.create(cwd, cwd)
  const session = await open(sessionManager)
  let totals, requests
  try {
    requests = await inspect(session, provider, [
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
          const part = await tools.devflow_obs_recall({ id, offset, end: offset + 13 })
          pages.push({ offset, line, found: page.text.startsWith('middle-marker'), next: page.nextOffset, part })
        }
        text(pages)
      `),
      batch('text("x".repeat(5000) + "hidden-in-script" + "y".repeat(5000))'),
      fauxAssistantMessage('Done'),
    ])
    assert.ok(requests.every(messages => !getCurrentTools(messages).some(tool => tool.name === 'devflow_obs')))
    const preview = resultText(requests[1], 'read')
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
      assert.deepEqual(page.part, { offset: page.offset, nextOffset: page.offset + 13, text: 'middle-marker', eof: true })
      assert.ok(page.next > page.offset)
    }
  }
  finally {
    session.dispose()
  }

  const reopened = SessionManager.open(sessionManager.getSessionFile(), cwd)
  const resumed = await open(reopened)
  try {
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
    await resumed.prompt('Recall the previous results')
    // Pi omits optional undefined fields when persisting the JSONL receipts.
    assert.equal(JSON.stringify(history.slice(0, requests.at(-1).length)), JSON.stringify(requests.at(-1)))
    const last = reopened.getBranch().findLast(entry => entry.type === 'message' && entry.message.role === 'toolResult').message
    assert.equal(last.isError, false, last.content.at(-1).text)
    assert.deepEqual(JSON.parse(last.content.at(-1).text), [['codemode', 1], ['read', 1], ['read', 1]])
    assert.deepEqual(observationUsage({ sessionManager: reopened }), totals)
  }
  finally {
    resumed.dispose()
  }
}))

test('无脚本时精简并回查 7 KiB 结果，重开 Code Mode 后回查免于再次精简且不影响后续脚本', () => withTempDirectory(async (cwd) => {
  const head = '甲'.repeat(1000) + '\n'
  const source = head + 'needle\n' + '乙'.repeat(1400)
  await writeFile(join(cwd, 'large.txt'), '甲'.repeat(4000) + '\nlarge-marker\n' + '乙'.repeat(4000))
  await writeFile(join(cwd, 'medium.txt'), source)
  const { open, provider } = fixture(cwd)
  const manager = SessionManager.create(cwd, cwd)
  const session = await open(manager, { tools: ['-codemode'], excludeTools: ['architect_codemode'] })
  const lookup = args => fauxAssistantMessage(fauxToolCall('devflow_obs', args), { stopReason: 'toolUse' })
  let id, offset, preview, body
  try {
    const requests = await inspect(session, provider, [
      fauxAssistantMessage(fauxToolCall('read', { path: 'large.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('read', { path: 'medium.txt' }), { stopReason: 'toolUse' }),
      lookup({ action: 'list' }),
      (messages) => {
        const { items } = JSON.parse(resultText(messages, 'devflow_obs'))
        assert.equal(items[0].bytes, Buffer.byteLength(source))
        id = items[0].id
        return lookup({ action: 'search', id, query: 'needle' })
      },
      (messages) => {
        offset = JSON.parse(resultText(messages, 'devflow_obs')).matches[0].offset
        return lookup({ action: 'recall', id, offset })
      },
      fauxAssistantMessage('Done'),
    ])
    assert.equal(session.getAllTools().find(tool => tool.name === 'devflow_obs').exposure, 'model-only')
    for (const messages of requests) {
      const names = new Set(getCurrentTools(messages).map(tool => tool.name))
      assert.ok(names.has('devflow_obs'))
      assert.ok(!['codemode', 'architect_codemode', ...OBSERVATION_TOOLS].some(name => names.has(name)))
    }
    const large = resultText(requests[1], 'read')
    assert.match(large, /已精简 read/)
    assert.doesNotMatch(large, /large-marker/)
    preview = resultText(requests[2], 'read')
    assert.match(preview, /已精简 read/)
    assert.equal(preview.match(/df_[a-f0-9]{24}/)?.[0], id)
    assert.doesNotMatch(preview, /needle/)
    assert.equal(offset, Buffer.byteLength(head))
    const page = resultText(requests.at(-1), 'devflow_obs')
    const end = page.indexOf('\n')
    body = page.slice(end + 1)
    assert.match(body, /^needle\n乙+/)
    assert.equal(body, source.slice(head.length, head.length + body.length))
    assert.ok(Buffer.byteLength(body) <= 4096)
    assert.equal(Number(page.slice(0, end).match(/nextOffset\D+(\d+)/)?.[1]), offset + Buffer.byteLength(body))
    assert.equal(observationUsage({ sessionManager: manager }).count, 2)
  }
  finally {
    session.dispose()
  }

  const reopened = SessionManager.open(manager.getSessionFile(), cwd)
  const resumed = await open(reopened, { tools: ['+codemode'] })
  try {
    const [history, recalled, independent] = await inspect(resumed, provider, [
      batch(`
        const page = await tools.devflow_obs_recall({ id: "${id}", offset: ${offset} })
        const file = await tools.read({ path: 'medium.txt' })
        text(page.text.repeat(3) + file.slice(0, 6))
      `),
      batch('text("x".repeat(3500) + "independent-marker" + "y".repeat(3500))'),
      fauxAssistantMessage('Done'),
    ])
    assert.equal(resultText(history, 'read'), preview)
    assert.ok(!getCurrentTools(history).some(tool => tool.name === 'devflow_obs'))
    const output = resultText(recalled, 'codemode')
    assert.ok(Buffer.byteLength(output) > 8192)
    assert.ok(output.includes(body.repeat(3) + source.slice(0, 6)))
    assert.doesNotMatch(output, /已精简 codemode/)
    const next = resultText(independent, 'codemode')
    assert.match(next, /已精简 codemode/)
    assert.doesNotMatch(next, /independent-marker/)
    const usage = observationUsage({ sessionManager: reopened })
    assert.equal(usage.count, 3)
    assert.equal(usage.nested, 1)
  }
  finally {
    resumed.dispose()
  }
}))
