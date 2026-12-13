import { isRecord, isUnknownArray } from './value-guards.ts'
import { workflowError } from './workflow-validation.ts'

export const DELIVERY_LIMITS = { changes: 12, text: 256, receipts: 4, followUps: 8, resolutions: 16 } as const

// The task already owns its outcome, rationale and verification. Keep only additional facts here.
export type WorkflowDeliveryRecord = {
  changes?: { path: string, sourceId: string }[]
  omittedChanges?: number
  receipts?: { summary: string, evidenceId: string }[]
  followUps?: string[]
  resolutions?: { issueId: string, verificationIndex: number, evidenceId: string }[]
}

function invalid(field: string): never {
  throw workflowError('WORKFLOW_DELIVERY_INVALID', '任务交付记录字段无效或超限：' + field)
}

function text(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > DELIVERY_LIMITS.text || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
    return invalid(name)
  return value.trim()
}

function items(value: unknown, field: 'changes' | 'receipts' | 'followUps' | 'resolutions') {
  if (value === undefined)
    return []
  if (!isUnknownArray(value) || value.length > DELIVERY_LIMITS[field])
    return invalid(field)
  return value
}

export function normalizeDeliveryRecord(value: unknown): WorkflowDeliveryRecord | undefined {
  if (value === undefined)
    return
  if (!isRecord(value))
    return invalid('delivery')
  const changes = items(value.changes, 'changes').map((item) => {
    if (!isRecord(item))
      return invalid('changes')
    const path = text(item.path, 'path')
    if (/^(?:[A-Za-z]:|[/\\])/u.test(path) || path.split(/[/\\]/u).includes('..'))
      return invalid('path')
    return { path, sourceId: text(item.sourceId, 'sourceId') }
  })
  const omitted = value.omittedChanges
  if (omitted !== undefined && (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 0))
    return invalid('omittedChanges')
  const receipts = items(value.receipts, 'receipts').map((item) => {
    if (!isRecord(item))
      return invalid('receipts')
    return { summary: text(item.summary, 'summary'), evidenceId: text(item.evidenceId, 'evidenceId') }
  })
  const followUps = [...new Set(items(value.followUps, 'followUps').map(item => text(item, 'followUps')))]
  const resolutions = items(value.resolutions, 'resolutions').map((item) => {
    if (!isRecord(item) || typeof item.verificationIndex !== 'number' || !Number.isSafeInteger(item.verificationIndex) || item.verificationIndex < 1)
      return invalid('resolutions')
    return { issueId: text(item.issueId, 'issueId'), verificationIndex: item.verificationIndex, evidenceId: text(item.evidenceId, 'evidenceId') }
  })
  if (!changes.length && !omitted && !receipts.length && !followUps.length && !resolutions.length)
    return
  return {
    ...(changes.length ? { changes } : {}),
    ...(omitted ? { omittedChanges: omitted } : {}),
    ...(receipts.length ? { receipts } : {}),
    ...(followUps.length ? { followUps } : {}),
    ...(resolutions.length ? { resolutions } : {}),
  }
}
