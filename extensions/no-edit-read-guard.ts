import { resolve } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { onLifecycleReset } from './runtime-state.ts'

// Same-file reads since the last edit/write in one run before a soft hint; the second hint fires at twice this.
export const NO_EDIT_READ_THRESHOLD = 6
const MAX_HINTS_PER_RUN = 2
const MAX_TRACKED_PATHS = 256
const MAX_PENDING_CALLS = 32
const MUTATION_TOOLS: ReadonlySet<string> = new Set(['edit', 'write'])
const CODEMODE_MUTATION = /\btools\.(?:edit|write)\s*\(/
// Only literal paths are recognised; variable paths inside loops are intentionally not guessed.
const CODEMODE_READ_PATH = /\btools\.read\(\s*\{(?:[^}\n]*?[,\s])?["']?path["']?\s*:\s*(["'`])((?:(?!\1)[^\n])+)\1/g

function codeOf(toolName: string, input: unknown) {
  if (toolName !== 'codemode' || !input || typeof input !== 'object')
    return undefined
  const code = (input as Record<string, unknown>).code
  return typeof code === 'string' ? code : undefined
}

export function isMutationCall(toolName: string, input: unknown): boolean {
  if (MUTATION_TOOLS.has(toolName))
    return true
  const code = codeOf(toolName, input)
  return code !== undefined && CODEMODE_MUTATION.test(code)
}

export function readPathsOf(toolName: string, input: unknown): string[] {
  if (toolName === 'read') {
    const path = input && typeof input === 'object' ? (input as Record<string, unknown>).path : undefined
    return typeof path === 'string' && path.trim() ? [path.trim()] : []
  }
  const code = codeOf(toolName, input)
  if (code === undefined)
    return []
  return [...code.matchAll(CODEMODE_READ_PATH)].map(match => match[2].trim()).filter(Boolean)
}

export function noEditReadHint(path: string, count: number) {
  return `NO_EDIT_PROGRESS 本回合自上次修改以来已读取 ${path} ${count} 次，仍没有任何 edit/write。停止重复读取，信息足够且职责允许就直接修改。`
    + '关键疑问阻碍执行时，先按公共职责路由交 architect 判断，活动工作流须到任务安全边界再交接。architect 仍无法判断时再向用户说明已知事实和待决问题。'
    + '缺少授权、必需工具不可用或无法安全合并已有改动时，直接暂停并说明未完成内容和阻塞点。只读任务可忽略本提示。'
}

/** Soft, bounded hint for runs that keep re-reading the same file without ever editing; never blocks or stops. */
export function registerNoEditReadGuard(pi: Pick<ExtensionAPI, 'on'>) {
  const counts = new Map<string, number>()
  const pending = new Map<string, { path: string, count: number }>()
  let hints = 0
  function clearProgress() {
    counts.clear()
    pending.clear()
    hints = 0
  }
  onLifecycleReset(pi, clearProgress, { agentStart: true, compact: true, externalInput: true })
  pi.on('tool_call', (event, ctx) => {
    if (event.parentToolCallId)
      return
    if (isMutationCall(event.toolName, event.input)) {
      clearProgress()
      return
    }
    for (const path of readPathsOf(event.toolName, event.input)) {
      const key = resolve(ctx?.cwd ?? process.cwd(), path)
      const count = (counts.get(key) ?? 0) + 1
      counts.delete(key)
      counts.set(key, count)
      if (counts.size > MAX_TRACKED_PATHS) {
        const oldest = counts.keys().next()
        if (!oldest.done)
          counts.delete(oldest.value)
      }
      if (hints < MAX_HINTS_PER_RUN && count >= NO_EDIT_READ_THRESHOLD * (hints + 1)
        && event.toolCallId && !pending.has(event.toolCallId)) {
        pending.set(event.toolCallId, { path, count })
        if (pending.size > MAX_PENDING_CALLS) {
          const oldest = pending.keys().next()
          if (!oldest.done)
            pending.delete(oldest.value)
        }
      }
    }
  })
  pi.on('tool_result', (event) => {
    const hit = pending.get(event.toolCallId)
    if (!hit)
      return
    pending.delete(event.toolCallId)
    if (event.isError || hints >= MAX_HINTS_PER_RUN || hit.count < NO_EDIT_READ_THRESHOLD * (hints + 1))
      return
    hints++
    return {
      content: [...(Array.isArray(event.content) ? event.content : []), { type: 'text' as const, text: noEditReadHint(hit.path, hit.count) }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    }
  })
}
