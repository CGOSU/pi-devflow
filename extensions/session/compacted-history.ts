import { createHash } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent'
import { toolResultFacts } from '../../src/tool-result.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { completedWorkflowBoundary } from '../role/role-context-completed.ts'
import { isRecord, type ContextMessage } from '../role/role-context-protocol.ts'
import type { RuntimeStateView } from '../runtime-state.ts'
import { nestedToolSettlement } from './general-tool-settlement.ts'
import { observationText, sessionPreviews } from './observation-archive.ts'

const MARKER = 'pi-devflow-compacted-history-v1'
type Result = Extract<ContextMessage, { role: 'toolResult' }>
type Reference = { id: string, key: string, hash: string }

function key(message: ContextMessage) {
  if (message.role === 'toolResult')
    return 'tool:' + message.toolCallId
  if (message.role === 'custom' && message.customType === WORKFLOW_TASK_MESSAGE_TYPE
    && isRecord(message.details) && typeof message.details.handoffId === 'string')
    return 'task:' + message.details.handoffId
}

// Never persist a second copy of the old conversation. Match only what is
// still visible after Pi's edits, role isolation, previews and source labels.
function signature(message: ContextMessage) {
  return createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function match(index: Map<string, ContextMessage>, ref: unknown) {
  if (!isRecord(ref) || typeof ref.id !== 'string' || !/^[\w-]+$/.test(ref.id) || typeof ref.key !== 'string')
    return
  const visible = index.get(ref.key)
  if (!visible)
    return
  const last = visible.role === 'toolResult' ? visible.content.at(-1) : undefined
  const label = last?.type === 'text' && last.text === '来源ID=' + ref.id ? last : undefined
  const original = label && visible.role === 'toolResult' ? { ...visible, content: visible.content.slice(0, -1) } : visible
  if (signature(original) === ref.hash)
    return { original, visible, label, id: ref.id }
}

function successfulRead(result: Result) {
  if (!toolResultFacts(result).confirmed)
    return false
  const calls = isRecord(result.details) ? result.details.calls : undefined
  if (result.toolName === 'read')
    return !result.nestedCalls && calls === undefined
  const nested = result.nestedCalls
  if (result.toolName !== 'codemode' || !nested?.complete || !nested.calls.length
    || !nestedToolSettlement(nested, result.toolCallId).ok || !nested.calls.every(call => call.name === 'read' && call.status === 'ok'))
    return false
  return calls === undefined || (Array.isArray(calls) && calls.length === nested.calls.length
    && calls.every((call, i) => call?.name === 'read' && call.status === 'ok' && call.id === nested.calls[i].id))
}

function shorten(message: ContextMessage, id: string, report: string) {
  if (message.role === 'toolResult' && successfulRead(message)) {
    const text = observationText(message)
    if (!text || Buffer.byteLength(text) < 2048 || /df_[a-f0-9]{24}|来源ID=|\[DevFlow 已精简/.test(text))
      return
    const head = text.slice(0, 180).replace(/[\uD800-\uDBFF]$/, '')
    const tail = text.slice(-180).replace(/^[\uDC00-\uDFFF]/, '')
    const preview = `[已完成任务的历史读取，原会话 entry=${id}]\n${head}\n…\n${tail}`
    return { ...message, content: [{ type: 'text' as const, text: preview }] }
  }

  // Only reference text that is present verbatim in the SAME visible final
  // receipt. Never shorten acceptance criteria, verification, or user input.
  const task = message.role === 'custom' && message.customType === WORKFLOW_TASK_MESSAGE_TYPE
  const source = task ? message.content : message.role === 'toolResult' && message.toolName === 'task_workflow' && observationText(message)
  if (typeof source !== 'string')
    return
  let constraints = false
  const replaced = source.split('\n').map((line) => {
    if (task && !line.startsWith('- '))
      constraints = line === '架构约束：'
    const match = task
      ? constraints && line.match(/^- (.+)$/)
      : line.match(/^ {3}- ((?:内容|摘要|实现原因)：.+)$/)
    if (!match || match[1].length < 80 || !report.includes(match[1]))
      return line
    return task ? '- [同工作流完成报告的约束]' : line.slice(0, line.indexOf('：') + 1) + '[同工作流完成报告]'
  }).join('\n')
  if (replaced === source)
    return
  if (task)
    return { ...message, content: replaced }
  if (message.role === 'toolResult')
    return { ...message, content: [{ type: 'text' as const, text: replaced }] }
}

function plan(event: SessionBeforeCompactEvent, ctx: ExtensionContext, state: RuntimeStateView) {
  const workflow = state.workflowState
  if (workflow?.status !== 'completed' || !ctx.isProjectTrusted() || event.willRetry || event.signal?.aborted || event.customInstructions
    || event.branchEntries.at(-1)?.id !== ctx.sessionManager.getLeafId())
    return
  const { entries, messages } = ctx.sessionManager.buildSessionProjection()
  const boundary = completedWorkflowBoundary(state, messages.filter(m => m.role !== 'system'), ctx)
  if (!boundary)
    return
  const first = entries.findIndex(e => e.sourceEntry.id === event.preparation.firstKeptEntryId)
  if (first < 0)
    return
  const rows: Reference[] = []
  const retained = entries.slice(first)
  const final = retained.find(e => e.messages.some(m => m.role === 'toolResult' && m.toolCallId === boundary.toolCallId))
  const receipt = final?.messages[0]
  if (!final || receipt?.role !== 'toolResult')
    return
  const report = observationText(receipt)
  if (!report)
    return
  const previews = sessionPreviews(event.branchEntries)
  for (const entry of retained) {
    if (entry === final)
      break
    const message = entry.messages[0]
    const identity = message && key(message)
    if (!identity)
      continue
    if (message.role === 'toolResult' && previews.has(message.toolCallId))
      continue
    if (message.role === 'custom' && (!isRecord(message.details) || message.details.workflowId !== workflow.workflowId))
      continue
    const prior = message.role === 'toolResult' && message.toolName === 'task_workflow'
      && isRecord(message.details) && message.details.workflowId === workflow.workflowId
      && observationText(message)?.startsWith('任务完成报告\n')
    const id = entry.sourceEntry.id
    if ((prior || boundary.omitted.has(message)) && shorten(message, id, report))
      rows.push({ id, key: identity, hash: signature(message) })
  }
  if (rows.length)
    return {
      first: event.preparation.firstKeptEntryId,
      parent: event.branchEntries.at(-1)?.id,
      rows,
      report: { id: final.sourceEntry.id, key: key(receipt), hash: signature(receipt) },
    }
}

export function registerCompactedHistory(pi: Pick<ExtensionAPI, 'on' | 'appendEntry'>, state: RuntimeStateView) {
  let pending: ReturnType<typeof plan>
  pi.on('session_compact', (event) => {
    const selected = pending
    pending = undefined
    if (!selected?.parent || event.fromExtension || event.compactionEntry.parentId !== selected.parent
      || selected.first !== event.compactionEntry.firstKeptEntryId)
      return
    try {
      pi.appendEntry(MARKER, { ...selected, compaction: event.compactionEntry.id })
    }
    catch { /* Without the marker the full history stays visible. */ }
  })
  pi.on('session_compact_failed', () => {
    pending = undefined
  })
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (state.runtimeDisposed || !messages.some(m => m.role === 'compactionSummary'))
      return
    try {
      const branch = ctx.sessionManager.getBranch()
      const marker = branch.findLast(e => e.type === 'custom' && e.customType === MARKER)
      const cut = branch.findLast(e => e.type === 'compaction')
      if (!cut || cut.fromHook || marker?.type !== 'custom' || !isRecord(marker.data) || !Array.isArray(marker.data.rows)
        || marker.data.compaction !== cut.id || marker.data.parent !== cut.parentId || marker.data.first !== cut.firstKeptEntryId)
        return
      const { rows, report } = marker.data
      const index = new Map<string, ContextMessage>()
      for (const message of messages) {
        const identity = key(message)
        if (!identity)
          continue
        if (index.has(identity))
          return
        index.set(identity, message)
      }
      const final = match(index, report)?.original
      if (final?.role !== 'toolResult' || final.toolName !== 'task_workflow')
        return
      const text = observationText(final)
      if (!text)
        return
      const changes = new Map<ContextMessage, ContextMessage>()
      for (const row of rows) {
        const found = match(index, row)
        if (!found)
          continue
        const replacement = shorten(found.original, found.id, text)
        if (found.label && replacement?.role === 'toolResult')
          replacement.content.push(found.label)
        if (replacement)
          changes.set(found.visible, replacement)
      }
      if (changes.size)
        return { messages: messages.map(m => changes.get(m) ?? m) }
    }
    catch { /* A malformed marker or projection never blocks the request. */ }
  })
  return (event: SessionBeforeCompactEvent, ctx: ExtensionContext, enabled: boolean) => {
    pending = undefined
    try {
      if (enabled)
        pending = plan(event, ctx, state)
    }
    catch { /* History optimization cannot block native compaction. */ }
  }
}
