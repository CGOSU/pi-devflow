import { realpathSync, statSync } from 'node:fs'
import { convertToLlm, DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext, serializeConversation, type SessionBeforeCompactEvent, type SessionEntry } from '@earendil-works/pi-coding-agent'
import type { RuntimeStateView } from '../runtime-state.ts'
import { completedWorkflowBoundary } from '../role/role-context-completed.ts'
import { historyBudget, physicalContextWindow } from '../role/role-context-history.ts'
import { groupToolMessages, hasCompleteToolPairs, isManagedHandoffMessage, type ContextMessage, isRecord } from '../role/role-context-protocol.ts'
import { splitNativeReadOutput } from '../../src/native-read-output.ts'
import { compactSearch } from './compaction-search.ts'
import { readHandoffArchive } from './session-replacement.ts'
import { createRecoveryCompaction } from './recovery-compaction.ts'
import { registerCompactedHistory } from './compacted-history.ts'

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
  const { body, nextOffset } = splitNativeReadOutput(text)
  if (!body.trim() || /^\[.*\]$/m.test(body))
    return
  const lines = body.split('\n').length
  const end = offset + lines - 1
  if (!Number.isSafeInteger(end) || (nextOffset !== undefined && nextOffset !== end + 1)
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || lines > limit)))
    return
  return `${path}:${offset}-${end}${nextOffset !== undefined ? ' (partial)' : ''}`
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
    if (group.failed || group.uncertain || owner.role !== 'assistant' || owner.stopReason !== 'toolUse' || !ids.has(owner))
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

// Pi already sends two independent summaries when it cuts inside a turn.
// A DevFlow dispatch can put most of the same user request in the first one.
// Keep both native requests, all messages in order, and the retained tail.
function rebalanceWorkflowSummary(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  if ((event.reason !== 'threshold' && event.reason !== 'overflow') || event.signal?.aborted || event.customInstructions)
    return
  const preparation = event.preparation
  if (!preparation?.isSplitTurn)
    return
  try {
    const window = physicalContextWindow(ctx.model)
    const { messagesToSummarize: history, turnPrefixMessages: prefix, previousSummary = '' } = preparation
    const dispatch = prefix[0]
    if (!window || !isManagedHandoffMessage(dispatch) || dispatch.role !== 'custom' || !isRecord(dispatch.details))
      return
    const workflowId = dispatch.details.workflowId
    const start = history.findLastIndex(message => message.role === 'user')
    if (start <= 0 || typeof workflowId !== 'string' || !workflowId)
      return
    const current = history.slice(start)
    const tasks = current.filter(isManagedHandoffMessage)
    if (!tasks.length || tasks.some(m => m.role !== 'custom' || !isRecord(m.details) || m.details.workflowId !== workflowId))
      return
    // Pi AI estimates fresh text at 3.5 characters/token. Measure the actual
    // serializer, not the previous role's usage or the size of the JSONL.
    const reserve = Math.max(preparation.settings?.reserveTokens ?? 0, DEFAULT_COMPACTION_SETTINGS.reserveTokens)
    const budget = (window - reserve) * 3.5
    const size = (messages: ContextMessage[]) => serializeConversation(convertToLlm(messages)).length
    if (size(history) + previousSummary.length <= budget)
      return
    const earlier = history.slice(0, start)
    const turn = [...current, ...prefix]
    if (!hasCompleteToolPairs(earlier) || !hasCompleteToolPairs(turn)
      || size(earlier) + previousSummary.length > budget || size(turn) > budget)
      return
    Object.assign(preparation, { messagesToSummarize: earlier, turnPrefixMessages: turn })
  }
  catch {
    // An unknown model or message format must not block native compaction.
  }
}

function editsSource(call: unknown) {
  return isRecord(call) && (call.name === 'edit' || call.name === 'write')
}

function hasNestedEdits(message: ContextMessage) {
  if (message.role !== 'toolResult')
    return false
  const details = message.details
  return message.nestedCalls?.calls.some(editsSource)
    || (isRecord(details) && Array.isArray(details.calls) && details.calls.some(editsSource))
}

// Only omit intact, original groups. Keep edits, replacements and Pi's recent-history boundary.
function completedHistory(messages: ContextMessage[], omitted: Set<ContextMessage>) {
  const groups = groupToolMessages(messages)
  if (!groups)
    return messages
  const removed = new Set<number>()
  for (const group of groups) {
    if (group.calls.length && !group.calls.some(editsSource)
      && group.indices.every(index => omitted.has(messages[index]) && !hasNestedEdits(messages[index])))
      group.indices.forEach(index => removed.add(index))
  }
  return removed.size && removed.size < messages.length ? messages.filter((_, index) => !removed.has(index)) : messages
}

// Pi may compact from the previous response's usage before the next context hook.
function reduceOversizedHistory(event: SessionBeforeCompactEvent, ctx: ExtensionContext, state: RuntimeStateView) {
  const { preparation } = event
  if (state.workflowState?.status !== 'completed' || (event.reason !== 'threshold' && event.reason !== 'overflow')
    || event.customInstructions || event.signal?.aborted || !historyBudget(ctx.model, { tokensBefore: preparation?.tokensBefore })?.overBudget)
    return
  try {
    const leaf = ctx.sessionManager.getLeafId()
    if (!leaf || event.branchEntries.at(-1)?.id !== leaf)
      return
    const messages = ctx.sessionManager.buildSessionProjection().messages.filter(message => message.role !== 'system')
    const boundary = completedWorkflowBoundary(state, messages, ctx)
    if (!boundary)
      return
    const messagesToSummarize = completedHistory(preparation.messagesToSummarize, boundary.omitted)
    const turnPrefixMessages = completedHistory(preparation.turnPrefixMessages, boundary.omitted)
    Object.assign(preparation, { messagesToSummarize, turnPrefixMessages })
  }
  catch {
    // Leave the original preparation to Pi when its projection cannot be verified.
  }
}

export function registerSourceCompaction(pi: Pick<ExtensionAPI, 'on' | 'appendEntry'>, state?: RuntimeStateView) {
  const recovery = state && createRecoveryCompaction(pi, state)
  const history = state && registerCompactedHistory(pi, state)
  pi.on('session_before_compact', (event, ctx) => {
    const preflight = recovery?.(event, ctx)
    history?.(event, ctx, event.reason === 'threshold' || preflight === true)
    if (preflight === false)
      return { cancel: true }
    if (state)
      reduceOversizedHistory(event, ctx, state)
    const native = preflight ? { ...event, reason: 'threshold' as const } : event
    rebalanceWorkflowSummary(native, ctx)
    beforeCompact(native, ctx)
  })
}
