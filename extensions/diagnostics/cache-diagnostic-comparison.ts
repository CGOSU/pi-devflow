import { isRecord, recordOrEmpty } from '../../src/value-guards.ts'

export type FingerprintBudget = { remaining: number }
type Fingerprint = (value: unknown, budget?: FingerprintBudget) => string
type Segment = { hash: string, bytes: number, type: string }
type SegmentView = { state: string, kind?: 'text' | 'array', count?: number, segments: Segment[] }
type PrefixDifference = { state: string, first?: number, beforeType?: string, afterType?: string, matched?: number, bytes?: number }
type Snapshot = { identity: string, model: string | undefined, fingerprints: Record<string, string>, system: SegmentView, context: SegmentView }
const valid = (value: string | undefined): value is string => typeof value === 'string' && value.startsWith('hmac:')
const maxItems = 4096
const maxSequenceBytes = 4 * 1024 * 1024
const itemTypes = new Set(['additional_tools', 'configuration_update', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'tool_search_call', 'tool_search_output', 'item_reference', 'message'])
const roles = new Set(['user', 'system', 'developer', 'assistant', 'tool'])

function itemType(value: unknown) {
  if (typeof value === 'string')
    return 'text'
  const { type, role } = recordOrEmpty(value)
  if ((type === undefined || type === 'message') && typeof role === 'string' && roles.has(role))
    return role
  return typeof type === 'string' && itemTypes.has(type) ? type : 'other'
}

function segments(value: unknown, fingerprint: Fingerprint): SegmentView {
  if (value === undefined)
    return { state: 'missing', segments: [] }
  if (!Array.isArray(value) && typeof value !== 'string')
    return { state: 'unavailable-shape', segments: [] }
  const count = typeof value === 'string' ? Math.ceil(value.length / 8192) : value.length
  const observed: Segment[] = []
  const budget = { remaining: maxSequenceBytes }
  for (let index = 0; index < Math.min(count, maxItems); index++) {
    const item = typeof value === 'string' ? value.slice(index * 8192, (index + 1) * 8192) : value[index]
    const before = budget.remaining
    const hash = fingerprint(item, budget)
    if (!valid(hash))
      break
    observed.push({ hash, bytes: before - budget.remaining, type: itemType(item) })
  }
  return { count, kind: typeof value === 'string' ? 'text' : 'array', segments: observed, state: count === observed.length ? 'complete' : 'partial' }
}

function prefixDifference(before: SegmentView | undefined, after: SegmentView, overlap: boolean): PrefixDifference {
  if (!before)
    return { state: overlap ? 'unknown-overlap' : 'unknown-no-baseline' }
  if (before.state === 'unavailable-payload' || after.state === 'unavailable-payload')
    return { state: 'unknown-payload' }
  if (before.state === 'missing' || after.state === 'missing')
    return { state: 'unknown-missing' }
  if (before.state === 'unavailable-budget' || after.state === 'unavailable-budget')
    return { state: 'unknown-partial' }
  if (!before.kind || before.kind !== after.kind || before.count === undefined || after.count === undefined)
    return { state: 'unknown-shape' }
  let matched = 0, bytes = 0
  const common = Math.min(before.segments.length, after.segments.length)
  while (matched < common && before.segments[matched].hash === after.segments[matched].hash) {
    bytes += after.segments[matched].bytes
    matched++
  }
  const evidence = { matched, bytes }
  if (matched < common) {
    return { ...evidence, state: 'changed', first: matched, beforeType: before.segments[matched].type, afterType: after.segments[matched].type }
  }
  if (matched === before.count && matched === after.count)
    return { ...evidence, state: 'same' }
  if (matched === before.count && after.count > matched)
    return { ...evidence, state: 'appended', first: matched, beforeType: 'end', afterType: after.segments[matched]?.type ?? 'unknown' }
  if (matched === after.count && before.count > matched)
    return { ...evidence, state: 'shortened', first: matched, beforeType: before.segments[matched]?.type ?? 'unknown', afterType: 'end' }
  return { ...evidence, state: 'unknown-partial' }
}

function compare(before: string | undefined, after: string) {
  if (before === undefined)
    return 'unknown-no-baseline'
  if (before === 'missing' || after === 'missing')
    return 'unknown-missing'
  if (!valid(before) || !valid(after))
    return 'unknown-unavailable'
  return before === after ? 'same' : 'changed'
}

function selectedField(topLevel: unknown, embedded: unknown[], incomplete: boolean) {
  if (incomplete)
    return { source: 'unknown-partial', value: undefined }
  if (!embedded.length)
    return { source: topLevel === undefined ? 'missing' : 'top-level', value: topLevel }
  return topLevel === undefined
    ? { source: 'input', value: embedded }
    : { source: 'both', value: [{ topLevel }, ...embedded] }
}

// Responses can carry tool declarations and system instructions in input. Keep their
// order within each category. The original input comparison also observes their positions.
function selectFields(payload: unknown) {
  const fields = recordOrEmpty(payload)
  const context = fields.input ?? fields.messages
  const systemItems: unknown[] = [], toolItems: unknown[] = []
  const incomplete = Array.isArray(context) && context.length > maxItems
  if (Array.isArray(context) && !incomplete) {
    for (const item of context) {
      const { type, role, content, tools } = recordOrEmpty(item)
      if ((type === 'additional_tools' || type === 'tool_search_output') && Array.isArray(tools))
        toolItems.push([type, tools])
      else if ((role === 'developer' || role === 'system') && (type === undefined || type === 'message') && content !== undefined)
        systemItems.push([role, content])
    }
  }
  const system = selectedField(fields.instructions ?? fields.system, systemItems, incomplete)
  const tools = selectedField(fields.tools, toolItems, incomplete)
  return { values: { system: system.value, context, tools: tools.value, cacheKey: fields.prompt_cache_key }, system, tools }
}

export function createCacheDiagnosticComparison(fingerprint: Fingerprint) {
  let previous: Snapshot | undefined
  return {
    reset() {
      previous = undefined
    },
    observe(identity: string, model: string | undefined, payload: unknown, overlapping: boolean) {
      const selection = selectFields(payload)
      const { values } = selection
      const fingerprints = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fingerprint(value)]))
      const system = segments(values.system, fingerprint), context = segments(values.context, fingerprint)
      if (selection.system.source === 'unknown-partial') {
        system.state = 'unavailable-budget'
        fingerprints.system = 'unavailable-budget'
        fingerprints.tools = 'unavailable-budget'
      }
      const payloadObserved = isRecord(payload)
      if (!payloadObserved) {
        system.state = context.state = 'unavailable-payload'
        for (const key of Object.keys(fingerprints))
          fingerprints[key] = 'unavailable-payload'
      }
      const baseline = !overlapping && previous?.identity === identity ? previous : undefined
      const result: Record<string, unknown> = {
        systemFieldSource: payloadObserved ? selection.system.source : 'unknown-payload',
        toolsFieldSource: payloadObserved ? selection.tools.source : 'unknown-payload',
        comparisonScope: 'same-runtime-only',
        comparisonState: overlapping
          ? 'unknown-overlap'
          : baseline ? 'comparable' : 'unknown-no-baseline',
        modelChange: !baseline
          ? 'unknown-no-baseline'
          : !baseline.model || !model
              ? 'unknown-missing'
              : baseline.model === model ? 'same' : 'changed',
      }
      for (const [key, value] of Object.entries(fingerprints)) {
        result[key + 'Fingerprint'] = value
        result[key + 'Change'] = overlapping ? 'unknown-overlap' : compare(baseline?.fingerprints[key], value)
      }
      for (const [key, view] of [['system', system], ['context', context]] as const) {
        result[key + 'SegmentsState'] = view.state
        result[key + 'SegmentsObserved'] = view.segments.length
        result[key + 'SegmentsCount'] = view.count
        const diff = prefixDifference(baseline?.[key], view, overlapping)
        result[key + 'PrefixChange'] = diff.state
        if (diff.first !== undefined) {
          result[key + 'FirstChange'] = diff.first
          result[key + 'Change'] = 'changed'
        }
        if (diff.state === 'same')
          result[key + 'Change'] = 'same'
        if (key === 'context' && view.kind === 'array' && diff.matched !== undefined && diff.bytes !== undefined) {
          result.contextMatchedPrefixItems = diff.matched
          result.contextMatchedPrefixTokenEstimate = Math.ceil(diff.bytes / 4)
          result.contextTokenEstimateMethod = 'utf8-json-bytes/4'
          result.contextFirstChangeBeforeType = diff.beforeType
          result.contextFirstChangeAfterType = diff.afterType
        }
      }
      // An overlapped request cannot serve as the next baseline.
      previous = overlapping ? undefined : { identity, model, fingerprints, system, context }
      return result
    },
  }
}
