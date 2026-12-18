import type { SystemMessage } from '@earendil-works/pi-ai'
import type { ContextWithSystemEvent, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../../src/value-guards.ts'

// Use the same section boundaries before and after compaction. Pi may update
// any section (including tools and rules), so never replay an older prompt.
export function stabilizeSystemInstructionPrefix(event: ContextWithSystemEvent, ctx: ExtensionContext) {
  const head = event.messages[0]
  if (head?.role !== 'system' || head.content !== '' || !head.sections)
    return
  const { model } = ctx
  if (model?.api !== 'openai-codex-responses' || !isRecord(model.compat))
    return
  const compat: Record<string, unknown> = model.compat
  if (compat.supportsMidConvoSystemMessages !== true)
    return

  const sections = Object.entries(head.sections)
  if (sections.length < 2 || sections[0][0] !== 'preamble' || !head.sections.preamble)
    return
  if (sections.some(([, text]) => typeof text !== 'string' || !text))
    return

  // Insert ahead of all existing deltas so later replacements and deletions
  // still win. Preserve Pi's order, including sections owned by other plugins.
  const initial = { ...head, sections: { preamble: head.sections.preamble } }
  const updates = sections.slice(1).map(([name, text]): SystemMessage => ({
    role: 'system',
    content: '',
    sections: { [name]: text },
    timestamp: head.timestamp,
  }))
  return { messages: [initial, ...updates, ...event.messages.slice(1)] }
}
