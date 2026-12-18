import { isRecord } from '../../src/value-guards.ts'

// Only a local validator can report partial progress. Neither the tool payload
// nor a serialized error can supply evidence to the supervisor.
type SourceProgress = { verified: ReadonlySet<string>, missing: number, checkpoint: boolean }
const corrections = new WeakMap<Error, SourceProgress>()

export function rejectTaskSources(code: 'TASK_MEMORY_VERIFICATION_INVALID' | 'TASK_MEMORY_SOURCE_MISSING', message: string, verified: ReadonlySet<string>, missing: number): never {
  const error = Object.assign(new Error(message), { code })
  corrections.set(error, { verified, missing, checkpoint: code === 'TASK_MEMORY_SOURCE_MISSING' })
  throw error
}

function improves(best: SourceProgress, next: SourceProgress) {
  if (next.missing >= best.missing || next.verified.size <= best.verified.size)
    return false
  for (const id of best.verified) {
    if (!next.verified.has(id))
      return false
  }
  return true
}

type Rejections = { count: number, calls: Set<string>, best?: SourceProgress }
const REJECTION_LIMIT = 3

/** Local to one execution identity. A better failed submission starts a new
 * streak at one. Its strictly decreasing deficit bounds the number of resets. */
export function createRejectionSupervisor() {
  const counts = new Map<string | undefined, Rejections>()
  function observe(key: string | undefined, callId: string, error?: unknown) {
    const entry: Rejections = counts.get(key) ?? { count: 0, calls: new Set() }
    if (entry.count >= REJECTION_LIMIT || entry.calls.has(callId))
      return { stop: entry.count >= REJECTION_LIMIT, firstStop: false }

    // Retain IDs across improvements. There are at most 32 checkpoint
    // sources (8 for completion), and only two retries before a stop.
    entry.calls.add(callId)
    const progress = error instanceof Error ? corrections.get(error) : undefined
    if (progress && (!entry.best || improves(entry.best, progress))) {
      if (entry.best)
        entry.count = 0
      entry.best = progress
    }
    entry.count++
    counts.set(key, entry)
    if (counts.size > 32) {
      const oldest = counts.keys().next()
      if (!oldest.done)
        counts.delete(oldest.value)
    }
    const stop = entry.count >= REJECTION_LIMIT
    return { stop, firstStop: stop }
  }
  function checkpointAdvanced() {
    for (const [key, entry] of counts) {
      if (entry.best?.checkpoint)
        counts.delete(key)
    }
  }
  return { observe, checkpointAdvanced, reset: () => counts.clear() }
}

/** Polling is judged once per pure status response. Only returned evidence
 * counts as new information, never the IDs the model tried to look up. */
export function createPollingSupervisor() {
  let scope: string | undefined
  const seen = new Set<string>()
  let repeats = 0
  let batch: { calls: Set<string>, fresh: boolean } | undefined
  function reset() {
    scope = undefined
    seen.clear()
    repeats = 0
    batch = undefined
  }
  function begin(calls: string[]) {
    const pending = new Set(calls)
    if (!calls.length || pending.size !== calls.length)
      return reset()
    batch = { calls: pending, fresh: false }
  }
  function observe(key: string, callId: string, detail: unknown, memory: unknown) {
    if (!batch?.calls.delete(callId))
      return { stop: false as const }
    if (scope !== key) {
      scope = key
      seen.clear()
      repeats = 0
    }
    const before = seen.size
    if (isRecord(memory) && memory.status === 'unavailable') {
      seen.add('unavailable')
    }
    else {
      const evidence = isRecord(memory) && Array.isArray(memory.evidence) ? memory.evidence : []
      // Explicit evidence returns the targeted results instead of the index.
      seen.add(detail === 'full' || (detail === 'sources' && !evidence.length) ? detail : 'summary')
      for (const item of evidence) {
        if (isRecord(item) && typeof item.id === 'string')
          seen.add('evidence:' + item.id)
      }
    }
    batch.fresh ||= seen.size > before
    if (batch.calls.size)
      return { stop: false as const }
    repeats = batch.fresh ? 0 : repeats + 1
    if (repeats >= 6)
      return { stop: true as const, firstStop: repeats === 6, code: 'WORKFLOW_STATUS_NO_PROGRESS' as const, executing: true as const }
    return { stop: false as const, hint: repeats === 3 }
  }
  return { begin, observe, reset }
}
