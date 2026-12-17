import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { PREVIEW_LIMIT } from '../../src/observation-text.ts'
import { isObservation, OBSERVATION_ENTRY, observationsForDisplay } from './observation-archive.ts'

type Savings = { original: number, preview: number, saved: number }
type ObservationUsage = Savings & { count: number, nested: number }
const integer = new Intl.NumberFormat('en-US')

// Use the same UTF-8 bytes / 4 approximation as cache diagnostics. The full
// preview includes the archive ID, recall instructions and omission markers.
function estimate(record: { bytes: number, previewBytes?: number }): Savings | undefined {
  const bytes = record.previewBytes
  if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > PREVIEW_LIMIT)
    return
  const original = Math.ceil(record.bytes / 4)
  const preview = Math.ceil(bytes / 4)
  return { original, preview, saved: original - preview }
}

export function observationUsage(ctx: Pick<ExtensionContext, 'sessionManager'>): ObservationUsage {
  const total = { count: 0, nested: 0, original: 0, preview: 0, saved: 0 }
  const seen = new Set<string>()
  for (const record of observationsForDisplay(ctx.sessionManager.getBranch())) {
    if (seen.has(record.id))
      continue
    seen.add(record.id)
    if (record.call !== record.root) {
      total.nested++
      continue
    }
    const usage = estimate(record)
    if (!usage)
      continue
    total.count++
    total.original += usage.original
    total.preview += usage.preview
    total.saved += usage.saved
  }
  return total
}

function savingsParts({ original, preview, saved }: Savings) {
  const percent = original ? `（${(100 * saved / original).toFixed(1)}%）` : ''
  return [
    `${integer.format(original)} → ${integer.format(preview)} tokens`,
    `预计节省 ${integer.format(saved)}${percent}`,
  ]
}

export function formatObservationSavings(usage: Savings) {
  return savingsParts(usage).join(' · ')
}

export function registerObservationUsage(pi: ExtensionAPI) {
  pi.registerEntryRenderer(OBSERVATION_ENTRY, ({ data }, _options, theme) => {
    if (!isObservation(data) || data.root !== data.call || !/^[a-z_]{1,32}$/.test(data.tool))
      return
    const usage = estimate(data)
    if (!usage)
      return
    const count = data.nestedCount
    const nested = count && Number.isSafeInteger(count) && count > 0 && count <= 256 ? ` · 嵌套归档 ${count} 项` : ''
    const label = theme.fg('dim', `↳ DevFlow · ${data.tool}${nested}`)
    const parts = savingsParts(usage).map(part => theme.fg('success', part))
    const amounts = parts.join(' · ')
    const line = label + ' · ' + amounts
    return {
      render(width) {
        if (width <= 0)
          return []
        if (visibleWidth(line) <= width)
          return [line]
        const rows = visibleWidth(amounts) <= width ? [label, amounts] : [label, ...parts]
        return rows.flatMap(row => wrapTextWithAnsi(row, width))
      },
      invalidate() {},
    }
  })
}
