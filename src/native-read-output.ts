// Split only the two native read continuation notices. An undecorated result has no footer.
export function splitNativeReadOutput(text: string) {
  const match = /\n\n\[(?:(\d+) more lines in file|Showing lines (\d+)-(\d+) of (\d+)(?: \([^\n]+ limit\))?)\. Use offset=(\d+) to continue\.\]$/.exec(text)
  if (!match)
    return { body: text }
  const nextOffset = Number(match[5])
  return {
    body: text.slice(0, match.index),
    nextOffset,
    total: match[1] === undefined ? Number(match[4]) : nextOffset - 1 + Number(match[1]),
    start: match[2] === undefined ? undefined : Number(match[2]),
    end: match[3] === undefined ? undefined : Number(match[3]),
  }
}
