export const ARCHIVE_LIMIT = 4 * 1024 * 1024
export const PREVIEW_THRESHOLD = 6 * 1024
// The architect's default output budget also bounds previews from older sessions.
export const PREVIEW_LIMIT = 8 * 1024
export const PREVIEW_VERSION = 3
type PreviewVersion = 1 | 2 | typeof PREVIEW_VERSION
const PAGE_BYTES = 4096
export const EDGE_BYTES = 1536
const FAILURE = /(?:\b(?:fail(?:ed|ures?)?|fatal|panic)\b|(?:errors?|exception)\b|失败|出错|错误|异常)/i
const EXIT = /(?:\bexit(?:ed)?(?:[ _-]| with )?(?:code|status)\b|退出(?:码|状态))/i

// All offsets crossing the tool boundary are UTF-8 bytes, including search hits.
function boundary(data: Buffer, offset: number) {
  while (offset < data.length && (data[offset] & 0xC0) === 0x80)
    offset--
  return offset
}

function checkedData(text: string, offset: number) {
  const data = Buffer.from(text)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.length || offset !== boundary(data, offset))
    throw new RangeError('offset 必须是归档原文范围内的 UTF-8 字节边界。')
  return data
}

function excerpt(data: Buffer, hit: number) {
  const first = hit === 0 ? 0 : data.lastIndexOf(10, hit - 1) + 1
  const newline = data.indexOf(10, hit)
  let end = newline < 0 ? data.length : newline
  if (data[end - 1] === 13)
    end--
  const from = boundary(data, Math.max(first, hit - 96))
  const to = boundary(data, Math.min(end, hit + 352))
  return (from > first ? '…' : '') + data.toString('utf8', from, to) + (to < end ? '…' : '')
}

function diagnostics(middle: string) {
  const lines: string[] = []
  let exit = ''
  for (const [line] of middle.matchAll(/[^\r\n]+/g)) {
    const status = line.search(EXIT)
    if (status >= 0)
      exit = excerpt(Buffer.from(line), Buffer.byteLength(line.slice(0, status)))
    if (lines.length < 5) {
      const failure = line.search(FAILURE)
      if (failure >= 0)
        lines.push(excerpt(Buffer.from(line), Buffer.byteLength(line.slice(0, failure))))
    }
  }
  if (exit && !lines.includes(exit))
    lines.push(exit)
  return lines
}

function previewHeader(title: string, id: string, direct: boolean, version: PreviewVersion, head: number, tail: number) {
  // Historical previews are part of the cached request and the architect's receipt check.
  if (version === 1) {
    return [
      `[${title}，归档 ${id}]`,
      direct
        ? `无脚本时直接调用 devflow_obs，传入 {"action":"recall","id":"${id}","offset":0} 或 {"action":"search","id":"${id}","query":"关键词"}`
        : `tools.devflow_obs_recall({id:"${id}",offset:0}) 或 tools.devflow_obs_search({id:"${id}",query:"关键词"})`,
    ]
  }
  if (direct) {
    return [
      `[${title}，归档 id="${id}"]`,
      '无脚本时直接调用 devflow_obs，传 id 和 action="recall",offset=0 或 action="search",query="关键词"',
    ]
  }
  return [
    `[${title}]`,
    `const id="${id}"`,
    version === 2
      ? 'tools.devflow_obs_recall({id,offset:0}) 或 tools.devflow_obs_search({id,query:"关键词"})'
      : `tools.devflow_obs_recall({id,offset:${head},end:${tail}}) 或 tools.devflow_obs_search({id,query:"关键词"})`,
  ]
}

export function previewText(text: string, id: string, tool: string, direct = false, version: PreviewVersion = PREVIEW_VERSION) {
  const data = Buffer.from(text)
  if (data.length <= PREVIEW_THRESHOLD)
    return text
  const head = boundary(data, EDGE_BYTES)
  const tail = boundary(data, data.length - EDGE_BYTES)
  const evidence = diagnostics(data.toString('utf8', head, tail))
  return [
    ...previewHeader(`DevFlow 已精简 ${tool}，原文 ${data.length} 字节`, id, direct, version, head, tail),
    data.toString('utf8', 0, head),
    '…',
    ...evidence,
    ...(evidence.length ? ['…'] : []),
    data.toString('utf8', tail),
  ].join('\n')
}

export function observationPage(text: string, offset: number, end?: number) {
  const data = checkedData(text, offset)
  const limit = end === undefined ? data.length : boundary(data, Math.min(end, data.length))
  if (end !== undefined && (!Number.isSafeInteger(end) || limit <= offset))
    throw new RangeError('end 须为大于 offset 的 UTF-8 字节终点，范围内至少包含一个完整字符。')
  const nextOffset = boundary(data, Math.min(offset + PAGE_BYTES, limit))
  return { text: data.toString('utf8', offset, nextOffset), offset, nextOffset, eof: nextOffset === limit }
}

export function searchObservation(text: string, query: string, offset: number) {
  if (!query || /[\r\n]/.test(query) || Buffer.byteLength(query) > 256)
    throw new RangeError('query 必须是 1 至 256 个 UTF-8 字节的单行文本。')
  const data = checkedData(text, offset)
  const needle = Buffer.from(query)
  const matches: { line: number, offset: number, text: string }[] = []
  let nextOffset = offset
  let line = 1
  let counted = 0
  let bytes = 0
  while (nextOffset < data.length) {
    const hit = data.indexOf(needle, nextOffset)
    if (hit < 0)
      return { matches, nextOffset: data.length, eof: true }
    while (counted < hit) {
      if (data[counted++] === 10)
        line++
    }
    const match = { line, offset: hit, text: excerpt(data, hit) }
    bytes += Buffer.byteLength(JSON.stringify(match)) + 1
    if (bytes > PAGE_BYTES - 128 || matches.length === 8)
      break
    matches.push(match)
    const newline = data.indexOf(10, hit)
    nextOffset = newline < 0 ? data.length : newline + 1
  }
  return { matches, nextOffset, eof: nextOffset === data.length }
}
