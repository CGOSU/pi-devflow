import type { SystemMessage, Tool } from '@earendil-works/pi-ai'
import type { ContextWithSystemEvent, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../../src/value-guards.ts'

// Pi folds every earlier tool addition into the compaction snapshot. Recover only
// the batch boundaries from this branch. Definitions always come from the live head.
function toolBatches(branch: SessionEntry[], timestamp: number, tools: Tool[]) {
  const snapshot = branch.findLast(entry => entry.type === 'compaction')
  if (!snapshot?.systemMessage || Date.parse(snapshot.timestamp) !== timestamp)
    return

  let batches: Tool[][] | undefined = []
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message.role === 'system') {
      const { toolsAdded, toolsRemoved } = entry.message
      if (toolsRemoved?.length)
        batches = undefined
      else if (toolsAdded?.length)
        batches?.push(toolsAdded)
    }
    if (entry.type !== 'compaction')
      continue
    // After removals or redefinitions the next native snapshot becomes the new baseline.
    const current = entry.systemMessage?.toolsAdded ?? []
    if (!batches || JSON.stringify(batches.flat()) !== JSON.stringify(current))
      batches = current.length ? [current] : []
    if (entry === snapshot)
      break
  }
  if (!batches || batches.length < 2 || JSON.stringify(snapshot.systemMessage.toolsAdded) !== JSON.stringify(tools))
    return
  let offset = 0
  return batches.map(({ length }) => {
    const batch = tools.slice(offset, offset + length)
    offset += length
    return batch
  })
}

export function stabilizeCompactionToolPrefix(event: ContextWithSystemEvent, ctx: ExtensionContext) {
  const [head, summary] = event.messages
  if (head?.role !== 'system' || !head.toolsAdded?.length || head.toolsRemoved?.length || summary?.role !== 'compactionSummary')
    return
  const { model } = ctx
  if (model?.api !== 'openai-codex-responses' || !isRecord(model.compat))
    return
  const compat: Record<string, unknown> = model.compat
  if (compat.supportsMidConvoSystemMessages !== true || compat.supportsAdditionalTools !== true)
    return

  let branch: SessionEntry[]
  try {
    branch = ctx.sessionManager.getBranch()
  }
  catch {
    return
  }
  const batches = toolBatches(branch, summary.timestamp, head.toolsAdded)
  if (!batches)
    return
  const [initial, ...additions] = batches
  const deltas = additions.map((toolsAdded): SystemMessage => ({
    role: 'system',
    content: '',
    timestamp: head.timestamp,
    toolsAdded,
  }))
  return { messages: [{ ...head, toolsAdded: initial }, ...deltas, ...event.messages.slice(1)] }
}
