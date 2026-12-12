import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'
import type { ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { parseTaskMemoryIdentity } from '../../src/task-memory-parsing.ts'
import { isRecord } from '../../src/value-guards.ts'
import { DELIVERY_LIMITS } from '../../src/workflow-delivery-record.ts'
import { sameWorkflowHandoffIdentity } from '../../src/workflow-handoff.ts'
import { WORKFLOW_REPLAN_MESSAGE_TYPE, WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { WorkflowHandoffIdentity } from '../../src/workflow-types.ts'
import { nestedToolSettlement } from '../session/general-tool-settlement.ts'
import { toolResultFailed } from './task-memory-runtime.ts'

function safeText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DELIVERY_LIMITS.text
    && value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
}

// Only lexical project paths. Never inspect files or resolve links to collect a receipt.
function projectPath(cwd: string, value: unknown) {
  if (!safeText(value))
    return
  const target = value.replace(/^@/, '').replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
  if (/^(?:~|file:)/i.test(target) || (sep === '/' && target.includes('\\')))
    return
  const path = relative(cwd, resolve(cwd, normalize(target)))
  if (!safeText(path) || isAbsolute(path) || /^[a-z]:/i.test(path) || path === '..' || path.startsWith('..' + sep))
    return
  return path.split(sep).join('/')
}

function taskStart(branch: SessionEntry[], identity: WorkflowHandoffIdentity) {
  let start = -1
  const entries = new Set<string>()
  for (const [index, entry] of branch.entries()) {
    if (entry.id) {
      if (entries.has(entry.id))
        return -1
      entries.add(entry.id)
    }
    if (entry.type !== 'custom_message')
      continue
    if (start >= 0 && (entry.customType === WORKFLOW_TASK_MESSAGE_TYPE || entry.customType === WORKFLOW_REPLAN_MESSAGE_TYPE))
      return -1
    if (entry.customType === WORKFLOW_TASK_MESSAGE_TYPE && isRecord(entry.details) && entry.details.handoffId === identity.handoffId) {
      const parsed = parseTaskMemoryIdentity(entry.details)
      if (!parsed.ok || !sameWorkflowHandoffIdentity(parsed.value, identity))
        return -1
      start = index
    }
  }
  return start
}

function changedPaths(call: ToolCall, result: ToolResultMessage) {
  if (call.name !== result.toolName || result.isError !== false || toolResultFailed(result))
    return []
  const { details, nestedCalls } = result
  if (isRecord(details) && (details.outcomeUnknown === true || (details.status !== undefined && details.status !== 'ok')))
    return []
  if (call.name === 'edit' || call.name === 'write')
    return nestedCalls === undefined && !(isRecord(details) && details.calls !== undefined) ? [call.arguments?.path] : []
  if (call.name !== 'codemode' || nestedCalls?.complete !== true || !nestedToolSettlement(nestedCalls, call.id).ok)
    return []
  const children = nestedCalls.calls
  if (children.some(child => child.status !== 'ok' || (isRecord(child) && child.outcomeUnknown === true)))
    return []
  if (isRecord(details) && details.calls !== undefined) {
    const receipts = new Map(children.map(child => [child.id, child.name]))
    if (!Array.isArray(details.calls) || details.calls.length !== children.length)
      return []
    for (const item of details.calls) {
      if (!isRecord(item) || item.status !== 'ok' || item.outcomeUnknown === true
        || typeof item.id !== 'string' || receipts.get(item.id) !== item.name || !receipts.delete(item.id))
        return []
    }
  }
  return children.flatMap(child => child.name === 'edit' || child.name === 'write' ? [child.arguments?.path] : [])
}

/** Traceable successful writes in the current attempt. A complete call may itself still be pending. */
export function collectChangeEvidence(ctx: ExtensionContext, identity: WorkflowHandoffIdentity) {
  try {
    if (!ctx.isProjectTrusted() || ctx.sessionManager.getSessionId() !== identity.sessionId || !isAbsolute(ctx.cwd))
      return
    const branch = ctx.sessionManager.getBranch()
    const start = taskStart(branch, identity)
    if (start < 0)
      return
    const owners = new Map<string, ToolCall | undefined>()
    const results = new Map<string, { result: ToolResultMessage, sourceId: string } | undefined>()
    for (const entry of branch.slice(start + 1)) {
      if (entry.type !== 'message')
        continue
      const message = entry.message
      if (message.role === 'assistant') {
        for (const call of message.content) {
          if (call.type === 'toolCall' && call.id.trim())
            owners.set(call.id, owners.has(call.id) || message.stopReason !== 'toolUse' || message.errorMessage ? undefined : call)
        }
      }
      if (message.role === 'toolResult') {
        const id = message.toolCallId
        results.set(id, results.has(id) || !owners.has(id) || !safeText(entry.id) ? undefined : { result: message, sourceId: entry.id })
      }
    }
    const paths = new Map<string, string>()
    for (const [id, pair] of results) {
      const call = owners.get(id)
      if (!call || !pair)
        continue
      for (const value of changedPaths(call, pair.result)) {
        const path = projectPath(ctx.cwd, value)
        if (path) {
          paths.delete(path)
          paths.set(path, pair.sourceId)
        }
      }
    }
    if (paths.size) {
      const changes = [...paths].slice(-DELIVERY_LIMITS.changes).map(([path, sourceId]) => ({ path, sourceId }))
      return { changes, omittedChanges: paths.size - changes.length }
    }
  }
  catch {
    // A missing or unreadable receipt must never prevent completion.
  }
}
