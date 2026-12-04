import { realpathSync, statSync } from 'node:fs'
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, SessionEntry } from '@earendil-works/pi-coding-agent'
import { groupToolMessages, type ContextMessage, isRecord } from '../role/role-context-protocol.ts'
import { compactSearch } from './compaction-search.ts'
import { readHandoffArchive } from './session-replacement.ts'

// Pi 1.6 serializes only the first 2,000 characters of each tool result for summarization.
const TOOL_RESULT_LIMIT = 2000
const ARCHIVE_LIMIT = 32 * 1024 * 1024
const RESULT_DETAILS = new Map([
  ['read', ['truncation']],
  ['grep', ['truncation', 'matchLimitReached', 'linesTruncated']],
  ['ffgrep', ['totalMatched', 'totalFiles']],
])
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|go|rs|py|rb|php|java|kt|swift|cs|c|h|cpp|hpp|sql|sh)$/i
const FOCUS = '[pi-devflow 摘要说明] 保留用户约束、关键改动前后的行为、理由、失败和验证结果、待办。可回查的源码和补丁用路径、符号、行号及关键 entry ID 代替。无法恢复且文字不足以说明时保留必要片段。原会话中的历史内容可能与当前文件不同，不要推测缺失的逻辑。'

function isSource(path: string) {
  return SOURCE_FILE.test(path) && !/[\r\n]/.test(path)
}

function readLocation(args: Record<string, unknown>, text: string) {
  const { path, offset = 1, limit } = args
  if (typeof path !== 'string' || !isSource(path) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1)
    return
  if (Object.keys(args).some(key => !['path', 'offset', 'limit'].includes(key)))
    return
  // Unknown notices, decorated output and oversized single-line errors are not file contents.
  const notice = /\n\n\[(?:\d+ more lines in file|Showing lines \d+-\d+ of \d+(?: \([^\n]+ limit\))?)\. Use offset=(\d+) to continue\.\]$/.exec(text)
  const body = notice ? text.slice(0, notice.index) : text
  if (!body.trim() || /^\[.*\]$/m.test(body))
    return
  const lines = body.split('\n').length
  const end = offset + lines - 1
  if (!Number.isSafeInteger(end) || (notice && Number(notice[1]) !== end + 1)
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || lines > limit)))
    return
  return `${path}:${offset}-${end}${notice ? ' (partial)' : ''}`
}

type Result = Extract<ContextMessage, { role: 'toolResult' }>

function shorten(result: Result, args: unknown, entryId: string) {
  const knownDetails = RESULT_DETAILS.get(result.toolName)
  if (!knownDetails || result.isError !== false || result.content.length !== 1 || result.content[0].type !== 'text' || !isRecord(args))
    return
  if (result.details !== undefined && (!isRecord(result.details) || Object.keys(result.details).some(key => !knownDetails.includes(key))))
    return
  const text = result.content[0].text
  const visible = text.slice(0, TOOL_RESULT_LIMIT)
  const read = result.toolName === 'read'
  const location = read
    ? readLocation(args, text)
    : compactSearch(result.toolName, visible, isSource)
  if (!location)
    return
  const truncated = !read && visible.length < text.length ? '\n[truncated]' : ''
  const reference = `[source omitted, entry=${entryId}] ${location}${truncated}`
  if (reference.length + 80 >= visible.length)
    return
  return { ...result, content: [{ type: 'text' as const, text: reference }] }
}

// Only the original, unchanged message objects have provenance. A context_edit or
// another extension's replacement must never be resolved to the unedited source.
function sourceIds(branch: SessionEntry[], archive: SessionEntry[]) {
  const stored = new Map(archive.map(entry => [entry.id, entry]))
  const ids = new Map<ContextMessage, string>()
  if (stored.size !== archive.length)
    return ids
  for (const entry of branch) {
    if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')
      && JSON.stringify(stored.get(entry.id)) === JSON.stringify(entry))
      ids.set(entry.message, entry.id)
  }
  return ids
}

function project(messages: ContextMessage[], ids: Map<ContextMessage, string>) {
  const groups = groupToolMessages(messages)
  if (!groups)
    return messages
  const copy = [...messages]
  let changed = false
  for (const group of groups) {
    const owner = messages[group.indices[0]]
    if (group.failed || owner.role !== 'assistant' || owner.stopReason !== 'toolUse' || !ids.has(owner))
      continue
    for (const index of group.indices.slice(1)) {
      const result = messages[index]
      const id = ids.get(result)
      if (!id || result.role !== 'toolResult')
        continue
      const call = group.calls.find(call => call.id === result.toolCallId && call.name === result.toolName)
      const replacement = call && shorten(result, call.arguments, id)
      if (replacement) {
        copy[index] = replacement
        changed = true
      }
    }
  }
  if (!changed)
    return messages
  copy.push({ role: 'custom', customType: 'pi-init-summary-focus', content: FOCUS, display: false, timestamp: 0 })
  return copy
}

function beforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  if (event.reason !== 'threshold' || event.willRetry || event.signal?.aborted || event.customInstructions)
    return
  const { preparation, branchEntries } = event
  const file = ctx.sessionManager.getSessionFile?.()
  if (!file || !Array.isArray(preparation.messagesToSummarize) || !Array.isArray(preparation.turnPrefixMessages))
    return
  try {
    if (statSync(file).size > ARCHIVE_LIMIT)
      return
    const archive = readHandoffArchive(file, realpathSync(ctx.cwd), ctx.sessionManager.getSessionId())
    if (!archive.ok)
      return
    const ids = sourceIds(branchEntries, archive.value.getEntries())
    const messagesToSummarize = project(preparation.messagesToSummarize, ids)
    const turnPrefixMessages = project(preparation.turnPrefixMessages, ids)
    // Pi 1.6 reuses this preparation in its native generator. Replace only its
    // two transient inputs, leaving history, fileOps and the cut point untouched.
    Object.assign(preparation, { messagesToSummarize, turnPrefixMessages })
  }
  catch {
    // Missing, unreadable or inconsistent history leaves native compaction available.
  }
}

export function registerSourceCompaction(pi: Pick<ExtensionAPI, 'on'>) {
  pi.on('session_before_compact', beforeCompact)
}
