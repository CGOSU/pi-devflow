import { StringEnum } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { observationPage, searchObservation } from '../src/observation-text.ts'
import { branchObservations, originalText } from './session/observation-archive.ts'

type Query = { action?: unknown, id?: string, query?: string, offset?: number, end?: number }
type Access = (ctx: ExtensionToolContext, toolCallId: string, tool: string) => () => string

const [LIST, SEARCH, RECALL] = OBSERVATION_TOOLS
const actions = { [LIST]: 'list', [SEARCH]: 'search', [RECALL]: 'recall' }
type ArchiveTool = keyof typeof actions | typeof DIRECT_OBSERVATION
const id = Type.String({ pattern: '^df_[a-f0-9]{24}$' })
const keyword = Type.String({ minLength: 1, maxLength: 256 })
const offset = Type.Optional(Type.Integer({ minimum: 0 }))
const page = { nextOffset: Type.Integer(), eof: Type.Boolean() }
const parameters = { additionalProperties: false }
const queries = [
  {
    name: LIST,
    description: 'List archived results for this role and task, newest first. offset counts results.',
    parameters: Type.Object({ offset }, parameters),
    outputSchema: Type.Object({ ...page, items: Type.Array(Type.Object({ id, tool: Type.String(), bytes: Type.Integer() })) }),
  },
  {
    name: SEARCH,
    description: 'Search archived text for a literal single-line query (1–256 UTF-8 bytes). Lines start at 1. Resume with nextOffset in bytes.',
    parameters: Type.Object({ id, query: keyword, offset }, parameters),
    outputSchema: Type.Object({ ...page, matches: Type.Array(Type.Object({ line: Type.Integer(), offset: Type.Integer(), text: Type.String() })) }),
  },
  {
    name: RECALL,
    description: 'Read up to 4096 UTF-8 bytes in [offset,end). Keep end and use nextOffset until eof for this range.',
    parameters: Type.Object({ id, offset, end: Type.Optional(Type.Integer({ minimum: 1 })) }, parameters),
    outputSchema: Type.Object({ ...page, offset: Type.Integer(), text: Type.String() }),
  },
] as const

async function queryArchive(ctx: ExtensionToolContext, access: () => string, tool: ArchiveTool, params: Query) {
  const scope = access()
  const action = tool === DIRECT_OBSERVATION ? params.action : actions[tool]
  const start = params.offset ?? 0
  const branch = ctx.sessionManager.getBranch()
  if (action === 'list') {
    if (params.id !== undefined || params.query !== undefined)
      throw new RangeError('list 仅接受可选的 offset。')
    const records = branchObservations(branch, scope)
    const items = records.reverse().slice(start, start + 20).map(({ record }) => ({ id: record.id, tool: record.tool, bytes: record.bytes }))
    return { items, nextOffset: start + items.length, eof: start + items.length >= records.length }
  }
  if (!params.id || (action !== 'search' && action !== 'recall') || (action === 'search') !== (params.query !== undefined))
    throw new RangeError('search 需要 id 和 query，recall 需要 id。')
  const records = branchObservations(branch, scope, params.id)
  if (records.length !== 1)
    throw new Error('归档不可用。')
  const text = await originalText(ctx, records[0])
  access()
  return action === 'recall' ? observationPage(text, start, params.end) : searchObservation(text, params.query ?? '', start)
}

export function registerObservationTools(pi: ExtensionAPI, authorize: Access, prepareLoadout?: ToolDefinition['prepareLoadout']) {
  const common = { label: 'DevFlow 工具结果归档', annotations: { readOnlyHint: true, openWorldHint: false } }
  async function execute(ctx: ExtensionToolContext, callId: string, signal: AbortSignal | undefined, tool: ArchiveTool, params: Query) {
    try {
      signal?.throwIfAborted()
      const access = authorize(ctx, callId, tool)
      const result = await queryArchive(ctx, access, tool, params)
      signal?.throwIfAborted()
      access()
      // Return the exact page without inflating newlines and quotes through JSON escaping.
      const text = tool === DIRECT_OBSERVATION && 'text' in result
        ? `[offset=${result.offset} nextOffset=${result.nextOffset} eof=${result.eof}]\n${result.text}`
        : JSON.stringify(result)
      return { content: [{ type: 'text' as const, text }], structuredContent: result, details: {} }
    }
    catch (error) {
      const text = error instanceof RangeError ? error.message : '当前无权读取该归档或原文不可用。请核对来源，必要时定向补查。'
      return { content: [{ type: 'text' as const, text }], isError: true, details: {} }
    }
  }
  for (const query of queries) {
    pi.registerTool({
      ...common,
      ...query,
      exposure: 'codemode',
      execute(callId, params, signal, _onUpdate, ctx) {
        return execute(ctx, callId, signal, query.name, params)
      },
    })
  }
  pi.registerTool({
    ...common,
    name: DIRECT_OBSERVATION,
    exposure: 'model-only',
    prepareLoadout,
    description: 'Look up DevFlow previews directly, including older script archives. List recent results, search by id and literal single-line query, or recall up to 4096 bytes by id. Resume with nextOffset (items for list, UTF-8 bytes otherwise).',
    parameters: Type.Object({
      action: StringEnum(['list', 'search', 'recall'] as const),
      id: Type.Optional(id),
      query: Type.Optional(keyword),
      offset,
    }, parameters),
    execute(callId, params, signal, _onUpdate, ctx) {
      return execute(ctx, callId, signal, DIRECT_OBSERVATION, params)
    },
  })
}
