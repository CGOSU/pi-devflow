import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import type { CodemodeResult, CodemodeTool } from '@earendil-works/pi-codemode'
import { Type } from 'typebox'
import type { RuntimeStateView } from '../runtime-state.ts'
import { textOf } from '../runtime-state.ts'
import { workflowRunBinding } from '../workflow/workflow-tool-binding.ts'
import { ARCHITECT_CODEMODE, architectInspectionToolNames, canUseArchitectCodemode } from './architect-permissions.ts'

const MAX_TIMEOUT_MS = 60_000
const MAX_MEMORY_BYTES = 64 * 1024 * 1024
const MAX_OUTPUT_TOKENS = 10_000
const MAX_QUERIES = 256 // Pi's nested call receipt limit.

function output(text: string, isError: boolean, tokens = MAX_OUTPUT_TOKENS) {
  const limit = Math.min(tokens, MAX_OUTPUT_TOKENS) * 4
  const bounded = text.length > limit ? text.slice(0, limit) + '\n[输出已截断]' : text
  return { content: [{ type: 'text' as const, text: bounded }], isError, details: {} }
}

function scriptOutput(result: CodemodeResult, tokens?: number) {
  const lines: string[] = []
  if (!result.ok)
    lines.push(result.error.message)
  const failed = result.calls.filter(call => call.status !== 'ok')
  if (failed.length)
    lines.push('未成功的只读调用：' + failed.map(call => call.name + ' (' + call.status + ')').join('、'))
  for (const item of result.output) {
    if (item.type !== 'text')
      return output('架构只读脚本仅支持文本输出。', true)
    lines.push(item.text)
  }
  if (result.ok && result.value !== undefined)
    lines.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value))
  return output(lines.join('\n'), !result.ok || failed.length > 0, tokens)
}

function querySources(pi: ExtensionAPI) {
  const registered = pi.getAllTools()
  const allowed = new Set(architectInspectionToolNames({ getAllTools: () => registered }))
  return new Map(registered.filter(tool => allowed.has(tool.name) && tool.sourceInfo?.path)
    .map(tool => [tool.name, tool.sourceInfo.path]))
}

function inspectionTools(pi: ExtensionAPI, ctx: ExtensionToolContext, checkAccess: () => void, budget: AbortController): CodemodeTool[] {
  const sources = querySources(pi)
  function checkQuery(name: string) {
    checkAccess()
    if (querySources(pi).get(name) !== sources.get(name) || !ctx.tools.some(tool => tool.name === name))
      throw new Error(`只读工具 ${name} 当前不可用或已更换来源。`)
  }
  let queries = 0
  return ctx.tools.filter(tool => sources.has(tool.name)).map(({ name, description, outputSchema }) => ({
    name,
    description,
    async execute(args, { signal }) {
      if (++queries > MAX_QUERIES)
        budget.abort(new Error('已达到单次脚本的只读查询上限。'))
      checkQuery(name)
      const { result, isError } = await ctx.executeTool(name, args, { signal })
      checkQuery(name)
      const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
      if (isError)
        throw new Error(text || `只读查询 ${name} 失败。`)
      return outputSchema && result.structuredContent !== undefined ? result.structuredContent : text
    },
  }))
}

export function registerArchitectCodemode(pi: ExtensionAPI, state: RuntimeStateView) {
  const binding = workflowRunBinding(state)
  pi.registerTool({
    name: ARCHITECT_CODEMODE,
    label: '架构只读查询',
    exposure: 'model-only',
    executionMode: 'sequential',
    description: 'Architect only. Run a JavaScript async function body in QuickJS to batch and filter permitted local reads. Use ALL_TOOLS, await tools.read({path}), text(value) or return. No shell, MCP, models, writes, persistent store, images or workflow actions. Report any failed queries.',
    parameters: Type.Object({ code: Type.String({ minLength: 1, maxLength: 65536 }) }),
    async execute(_id, { code }, signal, _onUpdate, ctx) {
      try {
        const scope = binding.capture(ctx)
        const stopGeneration = state.userStopGeneration
        const budget = new AbortController()
        const cancellation = AbortSignal.any([budget.signal, signal, ctx.signal].filter(item => item !== undefined))
        const checkAccess = () => {
          cancellation.throwIfAborted()
          if (state.userStopGeneration !== stopGeneration || binding.stale(scope, ctx) || !canUseArchitectCodemode(state, pi, ctx))
            throw new Error('当前职责或工作流状态不允许架构只读脚本。')
        }
        checkAccess()
        const { CodemodeSandbox, parseCodemodeSource } = await import('@earendil-works/pi-codemode')
        const source = parseCodemodeSource(code)
        checkAccess()
        // Only the injected queries cross the VM boundary. Never load or persist the session store.
        const sandbox = new CodemodeSandbox({
          tools: inspectionTools(pi, ctx, checkAccess, budget),
          timeoutMs: Math.min(source.options.timeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS),
          memoryLimitBytes: MAX_MEMORY_BYTES,
        })
        try {
          const result = await sandbox.execute(source.code, { signal: cancellation })
          checkAccess()
          return scriptOutput(result, source.options.maxOutputTokens)
        }
        finally {
          await sandbox.close()
        }
      }
      catch (error) {
        return output(textOf(error), true)
      }
    },
  })
}
