import { createHash } from 'node:crypto'
import type { ExtensionContext, SessionEntry, ToolResultEvent } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../../src/value-guards.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { ARCHIVE_LIMIT, PREVIEW_THRESHOLD, PREVIEW_VERSION, previewText } from '../../src/observation-text.ts'
import { nestedToolSettlement } from './general-tool-settlement.ts'
import { readObservation } from './observation-files.ts'

export const OBSERVATION_ENTRY = 'pi-devflow-observation-v1'

type Result = Extract<Extract<SessionEntry, { type: 'message' }>['message'], { role: 'toolResult' }>
type Source = { scope: string, root: string, call: string, tool: string }
type Observation = Source & {
  id: string
  bytes: number
  storage: 'session' | 'file'
  // Keep the first preview's instructions even after switching modes or reloading.
  direct?: true
  previewVersion?: 2 | typeof PREVIEW_VERSION
  // Local display metadata. Older entries and unabridged child calls have neither.
  previewBytes?: number
  nestedCount?: number
}
type Archived = { record: Observation, result: Result }

export function observationId(source: Source, text: string) {
  const { scope, root, call, tool } = source
  return 'df_' + createHash('sha256').update(JSON.stringify([scope, root, call, tool])).update(text).digest('hex').slice(0, 24)
}

export function observationRecord(source: Source, text: string, storage: Observation['storage']): Observation {
  const id = observationId(source, text)
  return { ...source, id, storage, bytes: Buffer.byteLength(text) }
}

export function observationText(result: Pick<ToolResultEvent, 'content' | 'isError'> & { details?: unknown }) {
  if (!toolResultFacts(result).confirmed || !Array.isArray(result.content) || !result.content.length)
    return
  const lines = []
  for (const part of result.content) {
    if (part?.type !== 'text' || typeof part.text !== 'string')
      return
    lines.push(part.text)
  }
  return lines.join('\n')
}

export function isObservation(data: unknown): data is Observation {
  return isRecord(data) && typeof data.scope === 'string' && typeof data.root === 'string'
    && typeof data.call === 'string' && typeof data.tool === 'string'
    && typeof data.id === 'string' && /^df_[a-f0-9]{24}$/.test(data.id)
    && (data.previewVersion === undefined || data.previewVersion === 2 || data.previewVersion === PREVIEW_VERSION)
    && typeof data.bytes === 'number' && Number.isSafeInteger(data.bytes) && data.bytes > PREVIEW_THRESHOLD && data.bytes <= ARCHIVE_LIMIT
    && ((data.storage === 'session' && data.call === data.root) || data.storage === 'file')
}

function recordsOnBranch(branch: SessionEntry[]) {
  return branch.flatMap(entry => entry.type === 'custom' && entry.customType === OBSERVATION_ENTRY && isObservation(entry.data) ? [entry.data] : [])
}

// Reused tool IDs can make recall ambiguous. They must never change an earlier
// provider request. Derive the preview only from the exact text being sent.
export function sessionPreviews(branch: SessionEntry[]) {
  const previews = new Map<string, Observation[]>()
  for (const record of recordsOnBranch(branch)) {
    if (record.storage === 'session') {
      const rows = previews.get(record.call) ?? []
      rows.push(record)
      previews.set(record.call, rows)
    }
  }
  return previews
}

// Pi keeps original top-level receipts. Custom entries only index those receipts
// or private files for script data that never appears in the conversation.
export function branchObservations(branch: SessionEntry[], scope: string, id?: string): Archived[] {
  const records = recordsOnBranch(branch).filter(row => row.scope === scope && (id === undefined || row.id === id))
  return settledObservations(branch, records)
}

export function observationsForDisplay(branch: SessionEntry[]) {
  return settledObservations(branch, recordsOnBranch(branch)).map(item => item.record)
}

function settledObservations(branch: SessionEntry[], records: Observation[]): Archived[] {
  if (!records.length)
    return []
  const roots = new Set(records.map(record => record.root))
  const edited = new Set(branch.flatMap(entry => entry.type === 'context_edit' ? [entry.targetId] : []))
  const owners = new Map<string, string>()
  const results = new Map<string, Result>()
  const invalid = new Set<string>()
  for (const entry of branch) {
    if (entry.type !== 'message' || edited.has(entry.id))
      continue
    const message = entry.message
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== 'toolCall' || !roots.has(part.id))
          continue
        if (owners.has(part.id) || message.stopReason === 'error' || message.stopReason === 'aborted')
          invalid.add(part.id)
        owners.set(part.id, part.name)
      }
    }
    if (message.role === 'toolResult' && roots.has(message.toolCallId)) {
      if (results.has(message.toolCallId) || owners.get(message.toolCallId) !== message.toolName
        || !toolResultFacts(message).confirmed || (message.nestedCalls !== undefined && !nestedToolSettlement(message.nestedCalls, message.toolCallId).ok))
        invalid.add(message.toolCallId)
      results.set(message.toolCallId, message)
    }
  }
  const observations: Archived[] = []
  for (const record of records) {
    const result = results.get(record.root)
    if (!result || invalid.has(record.root))
      continue
    if (record.call === record.root) {
      if (record.tool !== result.toolName || (record.storage === 'file' && !observationText(result)?.includes(record.id)))
        continue
    }
    else if (!result.nestedCalls?.calls.some(call => call.id === record.call && call.name === record.tool && call.status === 'ok')) {
      continue
    }
    observations.push({ record, result })
  }
  return observations
}

export async function originalText(ctx: ExtensionContext, { record, result }: Archived) {
  const text = record.storage === 'session'
    ? observationText(result)
    : await readObservation(ctx, record.id, record.bytes)
  if (!text || Buffer.byteLength(text) !== record.bytes || observationId(record, text) !== record.id)
    throw new Error('归档内容校验失败。')
  if (record.storage === 'file' && record.call === record.root && observationText(result) !== previewText(text, record.id, record.tool, false, record.previewVersion ?? 1))
    throw new Error('归档预览已变更。')
  return text
}
