// Pi grep repeats the path on each row. ffgrep puts it on a separate header.
const grepRow = /^((?:[A-Za-z]:[/\\])?[^\s:]+?)([:-])([1-9]\d*)\2 /
const ffgrepHeader = /^((?:[A-Za-z]:[/\\])?[^\s:]+)(  \[(?:\w+ in git|(?:VERY )?often touched file)\])?$/
const ffgrepRow = /^ ([1-9]\d*)([:-]) /

export function compactSearch(toolName: string, text: string, isSource: (path: string) => boolean): string | undefined {
  if (toolName !== 'grep' && toolName !== 'ffgrep')
    return undefined
  const grouped = toolName === 'ffgrep'
  const lines = text.split('\n')
  const output: string[] = []
  let changed = false
  let i = 0
  while (i < lines.length) {
    const start = i
    const file = (grouped ? ffgrepHeader : grepRow).exec(lines[i])
    if (!file || !isSource(file[1])) {
      output.push(lines[i++])
      continue
    }
    if (grouped)
      i++
    const hits: string[] = []
    while (i < lines.length) {
      const row = (grouped ? ffgrepRow : grepRow).exec(lines[i])
      if (!row || (!grouped && row[1] !== file[1]))
        break
      if (row[2] === ':')
        hits.push(grouped ? row[1] : row[3])
      i++
    }
    // Pi can cut the input in the leading context, before the first match.
    if (!hits.length) {
      output.push(...lines.slice(start, i))
      continue
    }
    const annotation = grouped ? file[2] ?? '' : ''
    output.push(file[1] + ':' + hits.join(',') + annotation)
    changed = true
  }
  return changed ? output.join('\n') : undefined
}
