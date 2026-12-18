import assert from 'node:assert/strict'
import test from 'node:test'
import { runToolCall } from '@earendil-works/pi-agent-core'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { observationUsage } from '../extensions/session/observation-usage.ts'
import { callToolCall, createExtensionHarness, emitExtensionEvent, emitToolResult } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

const name = 'architect_codemode'
const forbidden = ['write', 'edit', 'bash', 'mcp__docs__read', 'codemode', 'switch_role', 'task_workflow', 'unknown']

async function fixture(cwd) {
  const tools = ['read', 'grep', ...forbidden].map(name => ({
    name,
    exposure: 'direct',
    sourceInfo: { source: 'builtin', path: 'builtin:' + name },
  }))
  tools.push({ name: 'ffgrep', sourceInfo: { source: 'npm:@ff-labs/pi-fff@1.0', scope: 'user', path: '/plugins/search.ts' } })
  for (const control of ['switch_role', 'task_workflow'])
    tools.find(tool => tool.name === control).sourceInfo = { path: '/devflow/index.ts' }
  tools.push({ name, exposure: 'model-only', sourceInfo: { path: '/devflow/index.ts' } })
  const activeTools = tools.map(tool => tool.name)
  const h = createExtensionHarness([], {
    cwd,
    trusted: true,
    model: { provider: 'openai-codex', id: 'gpt-5.6-sol', reasoning: true, thinkingLevelMap: { max: 'max' } },
    allTools: tools,
    activeTools,
  })
  const tool = h.tools.find(tool => tool.name === name)
  assert.ok(tool, '扩展应提供 architect 的受限只读脚本入口')
  assert.equal(tool.exposure, 'model-only')
  await emitExtensionEvent(h, 'session_start')
  await h.tools.find(tool => tool.name === 'switch_role').execute('switch', { role: 'architect' }, undefined, undefined, h.context)
  await emitExtensionEvent(h, 'agent_start')
  const calls = []
  h.context.tools = tools
  h.context.executeTool = async (toolName, args, { signal }) => {
    calls.push([toolName, args])
    signal.throwIfAborted()
    const blocked = await callToolCall(h, toolName, args, { toolCallId: 'batch/' + calls.length, parentToolCallId: 'batch' })
    const text = blocked?.reason ?? (args.path === 'missing' ? 'file not found' : args.path)
    return { isError: Boolean(blocked || args.path === 'missing'), result: { content: [{ type: 'text', text }] } }
  }
  const run = async (code, signal, id = 'batch') => {
    const call = { type: 'toolCall', id, name, arguments: { code } }
    const agentTool = { ...tool, execute: (...args) => tool.execute(...args, h.context) }
    const outcome = await runToolCall(call, {
      signal,
      assistantMessage: { role: 'assistant', content: [call] },
      context: { messages: [], tools: [agentTool] },
      tools: [agentTool],
    })
    return { ...outcome.result, isError: outcome.isError }
  }
  return { h, calls, run, activeTools }
}

function scriptTest(title, verify) {
  test(title, () => withTempDirectory(async (cwd) => {
    const batch = await fixture(cwd)
    try {
      await verify(batch)
    }
    finally {
      await emitExtensionEvent(batch.h, 'session_shutdown')
    }
  }))
}

scriptTest('architect 从同一批只读查询中过滤文本，子调用仍经过宿主工具守卫', async ({ h, calls, run }) => {
  const code = 'return (await Promise.all(["one", "two"].map(path => tools.read({ path })))).join(",")'
  assert.equal(await callToolCall(h, name, { code }, { toolCallId: 'batch' }), undefined)
  const result = await run(code)
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(result.content[0].text, 'one,two')
  assert.deepEqual(calls, [['read', { path: 'one' }], ['read', { path: 'two' }]])
})

scriptTest('同名工具替换架构只读入口后不能继承权限', async ({ h }) => {
  h.context.tools.find(tool => tool.name === name).sourceInfo.path = '/other/index.ts'
  assert.equal((await callToolCall(h, name))?.block, true)
  assert.doesNotMatch((await callToolCall(h, 'bash')).reason, /architect_codemode/)
})

scriptTest('MCP 不能继承同名规划或切角入口的权限', async ({ h }) => {
  for (const [name, input] of [['switch_role', { role: 'architect' }], ['task_workflow', { action: 'status' }]]) {
    const tool = h.context.tools.find(tool => tool.name === name)
    const source = tool.sourceInfo
    assert.equal(await callToolCall(h, name, input), undefined)
    tool.sourceInfo = { path: 'builtin:mcp' }
    assert.equal((await callToolCall(h, name, input))?.block, true)
    tool.sourceInfo = source
  }
})

scriptTest('沙箱只看见可调用的本地查询，不向脚本提供模型、文件、网络、MCP 或工作流控制', async ({ h, calls, run }) => {
  h.context.tools = h.context.tools.filter(tool => !['grep', 'ffgrep'].includes(tool.name))
  const result = await run(`
    for (const key of ${JSON.stringify(forbidden)}) {
      try { await tools[key]({}) } catch {}
    }
    return [ALL_TOOLS.map(tool => tool.name), typeof models, typeof process, typeof require, typeof fetch, typeof searchTools]
  `)
  assert.deepEqual(JSON.parse(result.content[0].text), [['read'], 'undefined', 'undefined', 'undefined', 'undefined', 'undefined'])
  assert.deepEqual(calls, [])
})

scriptTest('脚本存储仅本次有效，归档不可用时大输出按原预算截断', async ({ h, run }) => {
  const result = await run('store("saved", 42); text("a".repeat(100000))')
  assert.match(result.content[0].text, /截断/)
  assert.equal(Buffer.byteLength(result.content[0].text), 8 * 1024)
  assert.equal(result.details.fullOutputPath, undefined)
  assert.equal((await run('return typeof load("saved")')).content[0].text, 'undefined')
  assert.ok(!h.entries.some(entry => entry.type === 'codemode-store'))
})

scriptTest('架构脚本的长结果可在脚本内和关闭脚本后回查，显式 max_output_tokens 不触发归档', async ({ h, run, activeTools }) => {
  h.context.sessionManager.getSessionDir = () => h.context.cwd
  const sourceInfo = h.context.tools.find(tool => tool.name === name).sourceInfo
  const queries = h.tools.filter(tool => OBSERVATION_TOOLS.includes(tool.name))
  h.context.tools.push(...queries.map(tool => ({ ...tool, sourceInfo })))
  let serial = 0
  let parentToolCallId
  h.context.executeTool = async (toolName, args, { signal }) => {
    const toolCallId = parentToolCallId + '/' + ++serial
    assert.equal(await callToolCall(h, toolName, args, { toolCallId, parentToolCallId }), undefined)
    const tool = queries.find(tool => tool.name === toolName)
    const result = await tool.execute(toolCallId, args, signal, undefined, h.context)
    return { result, isError: result.isError === true }
  }
  async function execute(id, code) {
    parentToolCallId = id
    const input = { code }
    const event = { toolName: name, toolCallId: id }
    const call = { type: 'toolCall', name, id, arguments: input }
    h.branch.push({ type: 'message', id: 'owner-' + id, message: { role: 'assistant', content: [call] } })
    await emitExtensionEvent(h, 'tool_execution_start', { ...event, args: input })
    assert.equal(await callToolCall(h, name, input, event), undefined)
    const result = await run(code, undefined, id)
    assert.equal(result.isError, false, result.content[0].text)
    await emitToolResult(h, { ...event, input, ...result })
    await emitExtensionEvent(h, 'tool_execution_end', { ...event, result, isError: false })
    h.branch.push({ type: 'message', id: 'result-' + id, message: { role: 'toolResult', ...event, ...result } })
    return result.content[0].text
  }
  const code = 'text("甲".repeat(3000)); return "hidden-marker\\n" + "乙".repeat(3000)'
  assert.equal(await execute('exact', 'return "x".repeat(8192)'), 'x'.repeat(8192))
  const preview = await execute('archive', code)
  assert.match(preview, /已精简 architect_codemode/)
  assert.ok(Buffer.byteLength(preview) <= 8192)
  assert.doesNotMatch(preview, /hidden-marker/)
  const full = await execute('explicit', '// @options: {"max_output_tokens":4096}\n' + code)
  assert.equal(full, '甲'.repeat(3000) + '\nhidden-marker\n' + '乙'.repeat(3000))
  const lookup = await execute('lookup', `
    const { items } = await tools.devflow_obs_list({})
    const { id } = items[0]
    const { matches } = await tools.devflow_obs_search({ id, query: "hidden-marker" })
    const page = await tools.devflow_obs_recall({ id, offset: matches[0].offset })
    return [items.length, id, matches[0].line, page.text.startsWith("hidden-marker")]
  `)
  assert.deepEqual(JSON.parse(lookup), [1, preview.match(/df_[a-f0-9]{24}/)[0], 2, true])
  const params = { action: 'recall', id: JSON.parse(lookup)[1], offset: Buffer.byteLength('甲'.repeat(3000) + '\n') }
  const replay = await execute('replay', `
    const page = await tools.devflow_obs_recall({ id: "${params.id}", offset: ${params.offset} })
    return page.text.repeat(3)
  `)
  assert.match(replay, /^hidden-marker/)
  assert.match(replay, /输出已截断/)
  assert.ok(Buffer.byteLength(replay) <= 8192)
  const original = Math.ceil(Buffer.byteLength(full) / 4)
  const projected = Math.ceil(Buffer.byteLength(preview) / 4)
  assert.deepEqual(observationUsage(h.context), { count: 1, nested: 0, original, preview: projected, saved: original - projected })
  assert.doesNotMatch(preview, /预计节省|previewBytes/)

  const direct = h.tools.find(tool => tool.name === DIRECT_OBSERVATION)
  h.context.tools.push({ ...direct, sourceInfo })
  activeTools.splice(activeTools.indexOf(name), 1, DIRECT_OBSERVATION)
  const call = { toolCallId: 'direct' }
  assert.equal(await callToolCall(h, DIRECT_OBSERVATION, params, call), undefined)
  const page = await direct.execute(call.toolCallId, params, undefined, undefined, h.context)
  assert.ok(page.structuredContent.text.startsWith('hidden-marker'))
  assert.equal((await callToolCall(h, DIRECT_OBSERVATION, params, { ...call, parentToolCallId: 'batch' }))?.block, true)
  h.context.tools.at(-1).sourceInfo = { path: '/other/index.ts' }
  assert.equal((await callToolCall(h, DIRECT_OBSERVATION, params, call))?.block, true)
})

scriptTest('默认 8 KiB 预算合并 text 和返回值，保留完整的 UTF-8 字符和截断提示', async ({ run }) => {
  const exact = await run('text("中".repeat(2729)); return "🚀"')
  assert.equal(exact.content[0].text, '中'.repeat(2729) + '\n🚀')

  const over = await run('// @options: {"timeout_ms":5000}\ntext("中".repeat(1000)); return "🚀".repeat(2000)')
  assert.equal(over.isError, false)
  const text = over.content[0].text
  assert.match(text, /^中{1000}\n🚀+\n\[输出已截断\]$/u)
  assert.ok(Buffer.byteLength(text) <= 8192 && Buffer.byteLength(text) > 8192 - 4)
})

scriptTest('显式 max_output_tokens 可放大或收紧输出，仍受原有上限约束', async ({ run }) => {
  const output = async (tokens, code) => (await run(`// @options: {"max_output_tokens":${tokens}}\n${code}`)).content[0].text
  assert.equal(await output(3000, 'return "a".repeat(12000)'), 'a'.repeat(12000))
  assert.equal(await output(0, 'return "hidden"'), '\n[输出已截断]')
  assert.equal(await output(1, 'return "abc🚀"'), 'abc\n[输出已截断]')
  assert.equal(await output(20000, 'return "a".repeat(50000)'), 'a'.repeat(40000) + '\n[输出已截断]')
})

scriptTest('大段脚本错误也受默认字节预算限制且保留失败状态', async ({ run }) => {
  const result = await run('throw new Error("故障".repeat(3000))')
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /故障.*截断/s)
  assert.ok(Buffer.byteLength(result.content[0].text) <= 8192)
})

scriptTest('脚本失败、子调用错误、超时与取消不会报告为成功', async ({ calls, run }) => {
  const thrown = await run('throw new Error("test failure")')
  assert.equal(thrown.isError, true)
  assert.match(thrown.content[0].text, /test failure/)
  const caught = await run('try { await tools.read({path: "missing"}) } catch {}')
  assert.equal(caught.isError, true)
  assert.match(caught.content[0].text, /read \(error\)/)
  const timeout = await run('// @options: {"timeout_ms":10}\nwhile (true) {}')
  assert.equal(timeout.isError, true)
  assert.match(timeout.content[0].text, /timed out/)
  assert.equal((await run('await tools.read({path: "cancelled"})', AbortSignal.abort())).isError, true)
  assert.deepEqual(calls, [['read', { path: 'missing' }]])
})

scriptTest('会话取消会通知执行中的子查询', async ({ h, run }) => {
  const session = new AbortController()
  h.context.signal = session.signal
  let nestedSignal
  h.context.executeTool = async (_tool, _args, { signal }) => {
    nestedSignal = signal
    session.abort()
    return { result: { content: [] } }
  }
  const result = await run('await tools.read({path:"x"})', new AbortController().signal)
  assert.equal(result.isError, true)
  assert.equal(nestedSignal.aborted, true)
})

scriptTest('超出单批回执容量时止住脚本，不能由脚本捕获后继续读取', async ({ h, run }) => {
  let queries = 0
  h.context.executeTool = async () => {
    queries++
    return { isError: false, result: { content: [] } }
  }
  const result = await run('for (let i = 0; i < 258; i++) { try { await tools.read({path:"x"}) } catch {} }')
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /上限/)
  assert.equal(queries, 256)
})

scriptTest('扩展查询在本批次内更换注册来源时，丢弃在途结果并禁止继续派发', async ({ h, run, calls }) => {
  const execute = h.context.executeTool
  h.context.executeTool = async (...args) => {
    const result = await execute(...args)
    h.context.tools.find(tool => tool.name === 'ffgrep').sourceInfo.path = '/plugins/replacement.ts'
    return result
  }
  const result = await run('text(await tools.ffgrep({path:"stale"})); await tools.ffgrep({path:"again"})')
  assert.equal(result.isError, true)
  assert.doesNotMatch(result.content[0].text, /stale/)
  assert.deepEqual(calls, [['ffgrep', { path: 'stale' }]])
})

for (const [change, invalidate] of [
  ['可调用清单清空', (ctx) => {
    ctx.tools = []
  }],
  ['同名工具换为 MCP 来源', (ctx) => {
    ctx.tools.find(tool => tool.name === 'read').sourceInfo.path = 'builtin:mcp'
  }],
  ['切换会话', (ctx) => {
    ctx.sessionManager.getSessionId = () => 'changed'
  }],
]) {
  scriptTest(`脚本中途${change}后不沿用旧权限`, async ({ h, run, calls }) => {
    const execute = h.context.executeTool
    h.context.executeTool = async (...args) => {
      const result = await execute(...args)
      invalidate(h.context)
      return result
    }
    assert.equal((await run('await tools.read({path:"first"}); await tools.read({path:"second"})')).isError, true)
    assert.deepEqual(calls, [['read', { path: 'first' }]])
  })
}

scriptTest('执行入口和每个子调用前重新核实身份，不能在中途停止后继续读', async ({ h, calls, run }) => {
  const execute = h.context.executeTool
  h.context.executeTool = async (...args) => {
    const result = await execute(...args)
    await emitExtensionEvent(h, 'input', { source: 'interactive', text: '停止工作' })
    return result
  }
  const result = await run('await tools.read({path:"first"}); await tools.read({path:"second"})')
  assert.equal(result.isError, true)
  assert.equal((await run('await tools.read({path:"third"})')).isError, true)
  assert.deepEqual(calls, [['read', { path: 'first' }]])
})
