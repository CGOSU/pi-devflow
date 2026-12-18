import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { CodemodeResult, CodemodeTool } from '@earendil-works/pi-codemode'
import { Type } from 'typebox'
import { PREVIEW_LIMIT as DEFAULT_OUTPUT_BYTES } from '../../src/observation-text.ts'
import type { RuntimeStateView } from '../runtime-state.ts'
import { textOf } from '../runtime-state.ts'
import { workflowRunBinding } from '../workflow/workflow-tool-binding.ts'
import { ARCHITECT_CODEMODE, type ArchitectToolRegistry, architectInspectionToolNames, architectToolSnapshot, canUseArchitectCodemode, isArchitectInspectionTool } from './architect-permissions.ts'

const MAX_TIMEOUT_MS = 60_000
const MAX_MEMORY_BYTES = 64 * 1024 * 1024
const MAX_OUTPUT_TOKENS = 10_000
const TRUNCATION_NOTICE = '\n[输出已截断]'
const MAX_QUERIES = 256 // Pi's nested call receipt limit.

function boundedOutput(text: string, tokens?: number) {
  if (tokens !== undefined) {
    // Keep the existing four-code-unit estimate for explicit max_output_tokens.
    const limit = Math.min(tokens, MAX_OUTPUT_TOKENS) * 4
    return text.length <= limit ? text : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') + TRUNCATION_NOTICE
  }
  if (text.length <= DEFAULT_OUTPUT_BYTES && Buffer.byteLength(text) <= DEFAULT_OUTPUT_BYTES)
    return text
  const prefix = Buffer.alloc(DEFAULT_OUTPUT_BYTES - Buffer.byteLength(TRUNCATION_NOTICE))
  const written = prefix.write(text)
  return prefix.toString('utf8', 0, written) + TRUNCATION_NOTICE
}

function output(text: string, isError: boolean, tokens?: number) {
  return { content: [{ type: 'text' as const, text: boundedOutput(text, tokens) }], isError, details: {} }
}

function scriptOutput(result: CodemodeResult, archive: (text: string) => string | undefined, tokens?: number) {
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
  const text = lines.join('\n')
  const isError = !result.ok || failed.length > 0
  const preview = !isError && tokens === undefined ? archive(text) : undefined
  return output(preview ?? text, isError, tokens)
}

function querySources(registry: ArchitectToolRegistry) {
  const allowed = new Set(architectInspectionToolNames(registry))
  return new Map(registry.getAllTools().filter(tool => allowed.has(tool.name) && tool.sourceInfo?.path).map(tool => [tool.name, tool.sourceInfo.path]))
}

function inspectionTools(ctx: ExtensionToolContext, checkAccess: () => ArchitectToolRegistry, budget: AbortController): CodemodeTool[] {
  const sources = querySources(checkAccess())
  function checkQuery(name: string) {
    const registry = checkAccess()
    const path = registry.getAllTools().find(tool => tool.name === name)?.sourceInfo?.path
    if (path !== sources.get(name) || !isArchitectInspectionTool(registry, name) || !ctx.tools.some(tool => tool.name === name))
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

export function registerArchitectCodemode(
  pi: ExtensionAPI,
  state: RuntimeStateView,
  prepareLoadout: ToolDefinition['prepareLoadout'],
  archive: (ctx: ExtensionContext, id: string, text: string) => string | undefined,
) {
  const binding = workflowRunBinding(state)
  pi.registerTool({
    name: ARCHITECT_CODEMODE,
    label: '架构只读查询',
    exposure: 'model-only',
    prepareLoadout,
    executionMode: 'sequential',
    description: 'Combine local queries in one read-only QuickJS async body. Use ALL_TOOLS and await tools.read({path}). Filter in the script. Emit only relevant paths, line numbers and excerpts via text(value) or return. Default total output is 8 KiB UTF-8.',
    parameters: Type.Object({ code: Type.String({ minLength: 1, maxLength: 65536 }) }),
    async execute(id, { code }, signal, _onUpdate, ctx) {
      try {
        const scope = binding.capture(ctx)
        const stopGeneration = state.userStopGeneration
        const budget = new AbortController()
        const cancellation = AbortSignal.any([budget.signal, signal, ctx.signal].filter(item => item !== undefined))
        const checkAccess = () => {
          cancellation.throwIfAborted()
          const registry = architectToolSnapshot(pi)
          if (!registry || state.userStopGeneration !== stopGeneration || binding.stale(scope, ctx) || !canUseArchitectCodemode(state, registry, ctx))
            throw new Error('当前职责或工作流状态不允许架构只读脚本。')
          return registry
        }
        checkAccess()
        const { CodemodeSandbox, parseCodemodeSource } = await import('@earendil-works/pi-codemode')
        const source = parseCodemodeSource(code)
        // Only the injected queries cross the VM boundary. Never load or persist the session store.
        const sandbox = new CodemodeSandbox({
          tools: inspectionTools(ctx, checkAccess, budget),
          timeoutMs: Math.min(source.options.timeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS),
          memoryLimitBytes: MAX_MEMORY_BYTES,
        })
        try {
          const result = await sandbox.execute(source.code, { signal: cancellation })
          checkAccess()
          return scriptOutput(result, text => archive(ctx, id, text), source.options.maxOutputTokens)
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
