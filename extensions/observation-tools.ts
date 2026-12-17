import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { observationPage, searchObservation } from '../src/observation-text.ts'
import { branchObservations, originalText } from './session/observation-archive.ts'

type Query = { id?: string, query?: string, offset?: number }
type Access = (ctx: ExtensionToolContext, toolCallId: string, tool: string) => () => string

const [LIST, SEARCH, RECALL] = OBSERVATION_TOOLS
const id = Type.String({ pattern: '^df_[a-f0-9]{24}$' })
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
    parameters: Type.Object({ id, query: Type.String({ minLength: 1, maxLength: 256 }), offset }, parameters),
    outputSchema: Type.Object({ ...page, matches: Type.Array(Type.Object({ line: Type.Integer(), offset: Type.Integer(), text: Type.String() })) }),
  },
  {
    name: RECALL,
    description: 'Read up to 4096 bytes of historical tool output. Use nextOffset in UTF-8 bytes for the next page.',
    parameters: Type.Object({ id, offset }, parameters),
    outputSchema: Type.Object({ ...page, offset: Type.Integer(), text: Type.String() }),
  },
] as const

async function queryArchive(ctx: ExtensionToolContext, access: () => string, name: string, params: Query) {
  const scope = access()
  const records = branchObservations(ctx.sessionManager.getBranch(), scope, params.id)
  const start = params.offset ?? 0
  if (name === LIST) {
    const items = records.reverse().slice(start, start + 20).map(({ record }) => ({ id: record.id, tool: record.tool, bytes: record.bytes }))
    return { items, nextOffset: start + items.length, eof: start + items.length >= records.length }
  }
  if (!params.id || records.length !== 1)
    throw new Error('归档不可用。')
  const text = await originalText(ctx, records[0])
  access()
  return name === RECALL ? observationPage(text, start) : searchObservation(text, params.query ?? '', start)
}

export function registerObservationTools(pi: ExtensionAPI, authorize: Access) {
  for (const query of queries) {
    pi.registerTool({
      ...query,
      label: 'DevFlow 工具结果归档',
      exposure: 'codemode',
      annotations: { readOnlyHint: true, openWorldHint: false },
      async execute(callId, params, signal, _onUpdate, ctx) {
        try {
          signal?.throwIfAborted()
          const access = authorize(ctx, callId, query.name)
          const result = await queryArchive(ctx, access, query.name, params)
          signal?.throwIfAborted()
          access()
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, details: {} }
        }
        catch (error) {
          const text = error instanceof RangeError ? error.message : '当前 Code Mode 无权读取该归档或原文不可用。请核对来源，必要时定向补查。'
          return { content: [{ type: 'text', text }], isError: true, details: {} }
        }
      },
    })
  }
}
