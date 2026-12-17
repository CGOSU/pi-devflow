import { hash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { splitNativeReadOutput } from '../src/native-read-output.ts'
import { isArchitectReadOnlyTool } from '../src/tool-classification.ts'
import { onLifecycleReset } from './runtime-state.ts'

// Count fully covered reads, not the first observation or the requested number of lines.
export const NO_EDIT_READ_THRESHOLD = 6
const MAX_HINTS_PER_RUN = 2
const MAX_TRACKED_PATHS = 16
const MAX_TRACKED_LINES = 2048
const MAX_PENDING_CALLS = 32

interface FileCoverage {
  total: number
  hashes: Map<number, string>
  lastResult: number
  repeats: number
}

function positiveLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function visiblePage(text: string, offset: unknown, limit: unknown) {
  if (text.length > 64 * 1024 || !positiveLine(offset) || (limit !== undefined && !positiveLine(limit)))
    return
  const { body, nextOffset, total, start, end } = splitNativeReadOutput(text)
  // Diagnostics, archived observations and middle omissions do not establish line positions.
  if (!body.trim() || /^\[.*\]$/m.test(body) || /^Read image file \[/.test(body) || /(?:…|\.\.\.)\s*\d+ (?:tokens?|lines?|bytes?|characters?) (?:truncated|omitted)/i.test(body))
    return
  const lines = body.split('\n')
  const last = offset + lines.length - 1
  if (lines.length > MAX_TRACKED_LINES || (limit !== undefined && lines.length > limit) || !positiveLine(last)
    || (nextOffset !== undefined && (nextOffset !== last + 1 || !positiveLine(total) || total <= last))
    || (start !== undefined && (start !== offset || end !== last)))
    return
  return { offset, last, total: total ?? last, hashes: lines.map(line => hash('sha256', line, 'base64')) }
}

function trimOldest<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done)
      break
    map.delete(first.value)
  }
}

/** Advisory only. Never infer what a script returned from its source or its nested calls. */
export function registerNoEditReadGuard(pi: Pick<ExtensionAPI, 'on'>, willPreview?: (callId: string, text: string) => boolean) {
  const files = new Map<string, FileCoverage>()
  const pending = new Map<string, number>()
  let clock = 0
  let hints = 0
  function invalidate() {
    files.clear()
    pending.clear()
    clock = 0
  }
  onLifecycleReset(pi, () => {
    invalidate()
    hints = 0
  }, { agentStart: true, compact: true, externalInput: true })

  // Unknown tools and scripts may write. Drop observations on both sides rather than parse their code.
  pi.on('tool_call', (event) => {
    if (!isArchitectReadOnlyTool(event.toolName)) {
      invalidate()
      return
    }
    if (event.toolName === 'read' && !event.parentToolCallId && event.toolCallId && hints < MAX_HINTS_PER_RUN) {
      pending.set(event.toolCallId, clock)
      trimOldest(pending, MAX_PENDING_CALLS)
    }
  })
  pi.on('tool_result', (event, ctx) => {
    if (!isArchitectReadOnlyTool(event.toolName)) {
      invalidate()
      return
    }
    const before = pending.get(event.toolCallId)
    pending.delete(event.toolCallId)
    if (before === undefined || event.parentToolCallId || event.toolName !== 'read' || hints >= MAX_HINTS_PER_RUN)
      return
    const { path, offset = 1, limit } = event.input ?? {}
    if (!ctx?.cwd || typeof path !== 'string' || !path.trim() || /[\r\n]/.test(path))
      return
    const key = resolve(ctx.cwd, path)
    const part = event.content?.length === 1 ? event.content[0] : undefined
    const details = event.details
    const nativeDetails = details === undefined || (details !== null && typeof details === 'object' && !Array.isArray(details) && Object.keys(details).every(key => key === 'truncation'))
    const page = event.isError === false && nativeDetails && event.structuredContent === undefined && part?.type === 'text' && typeof part.text === 'string'
      && !willPreview?.(event.toolCallId, part.text)
      ? visiblePage(part.text, offset, limit)
      : undefined
    if (!page) {
      files.delete(key)
      return
    }

    const previous = files.get(key)
    const compatible = previous?.total === page.total && page.hashes.every((digest, index) => {
      const known = previous.hashes.get(page.offset + index)
      return known === undefined || known === digest
    })
    const file = compatible ? previous : { total: page.total, hashes: new Map<number, string>(), lastResult: 0, repeats: 0 }
    const coverage = file.hashes
    const covered = file.lastResult <= before && page.hashes.every((digest, index) => coverage.get(page.offset + index) === digest)
    file.repeats = covered ? file.repeats + 1 : 0
    file.lastResult = ++clock
    for (const [index, digest] of page.hashes.entries()) {
      const line = page.offset + index
      coverage.delete(line)
      coverage.set(line, digest)
    }
    trimOldest(coverage, MAX_TRACKED_LINES)
    files.delete(key)
    files.set(key, file)
    trimOldest(files, MAX_TRACKED_PATHS)
    if (file.repeats < NO_EDIT_READ_THRESHOLD * (hints + 1))
      return
    hints++
    const text = `NO_EDIT_PROGRESS ${path}:${page.offset}-${page.last} 的正文已在本轮工具结果中返回过。已有证据仍可用时直接复用；若问题尚未回答，按缺失的符号或行段定向查找。`
    return { content: [...event.content, { type: 'text' as const, text }] }
  })
}
