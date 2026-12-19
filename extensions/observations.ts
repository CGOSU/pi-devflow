import { hash } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext, ToolDefinition, ToolExecutionEndEvent } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../src/value-guards.ts'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { ARCHIVE_LIMIT, PREVIEW_LIMIT, PREVIEW_THRESHOLD, PREVIEW_VERSION, previewText } from '../src/observation-text.ts'
import { isArchitectReadOnlyTool } from '../src/tool-classification.ts'
import { workflowActionIdentity, workflowHandoffIdentity, workflowReplanIdentity } from '../src/workflow-handoff.ts'
import { activeRoleMatches, isExecutionBlockedState, onLifecycleReset, type RuntimeStateView } from './runtime-state.ts'
import { ARCHITECT_CODEMODE, architectToolSnapshot, canUseArchitectQueries, observationRoute } from './role/architect-permissions.ts'
import { workflowRunBinding } from './workflow/workflow-tool-binding.ts'
import { sourceReceiptsOnBranch } from './workflow/source-receipts.ts'
import { OBSERVATION_ENTRY, observationId, observationRecord, observationText, sessionPreviews } from './session/observation-archive.ts'
import { writeObservation } from './session/observation-files.ts'
import { registerObservationTools } from './observation-tools.ts'

const NATIVE = 'codemode'
const scripts = new Set([NATIVE, ARCHITECT_CODEMODE])

function observes(tool: string, input: Record<string, unknown>) {
  return tool === 'bash' || tool === NATIVE || tool === ARCHITECT_CODEMODE
    || (tool === 'task_workflow' && input?.action === 'status')
    || (tool !== 'obs_recall' && isArchitectReadOnlyTool(tool))
}

function scriptInput(event: ToolExecutionEndEvent) {
  const result = event.result
  const text = observationText({ ...result, isError: event.isError })
  if (text === undefined)
    return
  if (event.toolName === 'bash' && isRecord(result.structuredContent)) {
    const { exit_code: code, output } = result.structuredContent
    if (code !== 0)
      return
    if (event.parentToolCallId && typeof output === 'string')
      return output
  }
  return text
}

function largeText(text: string, threshold: number) {
  if (text.length > ARCHIVE_LIMIT || text.length * 3 <= threshold)
    return false
  const bytes = Buffer.byteLength(text)
  return bytes > threshold && bytes <= ARCHIVE_LIMIT
}

function accessScope(pi: ExtensionAPI, state: RuntimeStateView, ctx: ExtensionContext) {
  if (!ctx.isProjectTrusted?.() || isExecutionBlockedState(state) || state.workflowState?.status === 'paused')
    return
  const session = ctx.sessionManager.getSessionId()
  if (!session || (state.activeRole && !activeRoleMatches(state, ctx, pi.getThinkingLevel())))
    return
  const role = state.activeRole?.role
  const architect = role === 'architect'
  const active = pi.getActiveTools?.()
  if (!active?.includes(architect ? ARCHITECT_CODEMODE : NATIVE) && !active?.includes(DIRECT_OBSERVATION))
    return
  const registry = architectToolSnapshot(pi)
  if (!registry || (architect && !canUseArchitectQueries(state, registry, ctx)))
    return
  const route = observationRoute(registry, active, architect)
  if (!route)
    return
  const workflow = state.workflowState
  if (workflow && workflow.sessionId !== session)
    return
  const scope = hash('sha256', JSON.stringify([ctx.cwd, session, role, workflowActionIdentity(workflow), workflowHandoffIdentity(workflow), workflowReplanIdentity(workflow), workflow?.currentTaskId]))
  return { scope, route, threshold: architect ? PREVIEW_LIMIT : PREVIEW_THRESHOLD } as const
}

export function registerObservations(pi: ExtensionAPI, state: RuntimeStateView, prepareLoadout?: ToolDefinition['prepareLoadout']) {
  const binding = workflowRunBinding(state)
  type Root = NonNullable<ReturnType<typeof accessScope>> & {
    name: string
    claimed?: boolean
    queriedArchive?: boolean
    run: ReturnType<typeof binding.capture>
    stop: number
    nestedCount: number
    pending?: { text: string, preview: string }
  }
  const roots = new Map<string, Root>()
  const children = new Map<string, { parent: string, name: string }>()
  const cache = new WeakMap<ReturnType<typeof observationRecord>, { id: string, text: string }>()
  function reset() {
    roots.clear()
    children.clear()
  }
  onLifecycleReset(pi, reset, { agentStart: true, compact: true })
  pi.on('agent_end', reset)

  function current(ctx: ExtensionContext, id: string) {
    const root = roots.get(id)
    if (!root || root.stop !== state.userStopGeneration || binding.stale(root.run, ctx))
      return
    const access = accessScope(pi, state, ctx)
    if (access?.scope === root.scope && access.route === root.route)
      return root
  }

  pi.on('tool_call', (event, ctx) => {
    const { toolCallId: id, toolName: name, parentToolCallId: parent } = event
    if (parent) {
      if (name === DIRECT_OBSERVATION)
        return { block: true, reason: 'devflow_obs 仅支持顶层查询。' }
      const root = roots.get(parent)
      if (!root || !scripts.has(root.name))
        return
      // A script can combine pages with other reads. Keep its final output
      // intact without suppressing archives of independent child results.
      const query = OBSERVATION_TOOLS.some(tool => tool === name)
      if (query || name === 'obs_recall')
        root.queriedArchive = true
      if (query || observes(name, event.input))
        children.set(id, { parent, name })
      return
    }
    if (!id || (name !== DIRECT_OBSERVATION && !observes(name, event.input)))
      return
    const access = accessScope(pi, state, ctx)
    if (name === DIRECT_OBSERVATION && access?.route !== name)
      return { block: true, reason: '当前无法直接回查 DevFlow 归档。' }
    if (access && (!scripts.has(name) || access.route === name))
      roots.set(id, { name, ...access, run: binding.capture(ctx), stop: state.userStopGeneration, nestedCount: 0 })
  })

  registerObservationTools(pi, (ctx, callId, name) => {
    const query = children.get(callId)
    children.delete(callId)
    const rootId = query?.parent ?? callId
    const root = roots.get(rootId)
    if (!root)
      throw new Error('缺少归档查询调用。')
    if (name === DIRECT_OBSERVATION) {
      if (query || root.name !== name || root.claimed)
        throw new Error('缺少有效的顶层归档调用。')
      root.claimed = true
    }
    else if (query?.name !== name || !scripts.has(root.name)) {
      throw new Error('归档查询需要有效的 Code Mode 父调用。')
    }
    return () => {
      if (current(ctx, rootId) !== root)
        throw new Error('归档调用已过期。')
      return root.scope
    }
  }, prepareLoadout)

  // Only the end event includes changes from all tool_result handlers, including
  // redactions. No intermediate result is persisted or substituted in QuickJS.
  pi.on('tool_execution_end', async (event, ctx) => {
    const { toolCallId: id, toolName: name, parentToolCallId: parent } = event
    const child = children.get(id)
    children.delete(id)
    try {
      if (name === DIRECT_OBSERVATION || event.isError !== false || (parent && (child?.parent !== parent || child.name !== name)))
        return
      const rootId = parent ?? id
      const root = roots.get(rootId)
      if (!root || (parent ? !scripts.has(root.name) : root.name !== name))
        return
      if (!parent && root.queriedArchive)
        return
      const result = scriptInput(event)
      const text = name === ARCHITECT_CODEMODE ? root.pending?.text : result
      if (!text || !largeText(text, root.threshold) || (name === ARCHITECT_CODEMODE && result !== root.pending?.preview) || current(ctx, rootId) !== root)
        return
      const storage = parent || name === ARCHITECT_CODEMODE ? 'file' : 'session'
      // Pi appends this receipt after tool_execution_end. A reused ID could
      // otherwise apply the new marker to an identical, unmarked older result.
      if (storage === 'session' && ctx.sessionManager.getBranch().some(entry =>
        entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === id))
        return
      const record = observationRecord({ scope: root.scope, root: rootId, call: id, tool: name }, text, storage)
      if (storage === 'file') {
        await writeObservation(ctx, record.id, text)
        if (current(ctx, rootId) !== root)
          return
      }
      // Persist the preview format separately from the display-only size counters.
      if (!parent) {
        record.previewVersion = PREVIEW_VERSION
        if (root.route === DIRECT_OBSERVATION)
          record.direct = true
        const preview = root.pending?.preview ?? previewText(text, record.id, name, record.direct)
        record.previewBytes = Buffer.byteLength(preview)
        if (root.nestedCount)
          record.nestedCount = root.nestedCount
        if (storage === 'session')
          cache.set(record, { id: record.id, text: preview })
      }
      pi.appendEntry(OBSERVATION_ENTRY, record)
      if (parent)
        root.nestedCount++
    }
    catch {
      // A failed archive must never suppress output or change a tool's status.
    }
    finally {
      if (!parent)
        roots.delete(id)
    }
  })

  // Run after role selection and evidence checks. A preview is immutable from
  // the first provider request. Never re-pack an old, unmarked tool result.
  pi.on('context_with_system', (event, ctx) => {
    if (!ctx.isProjectTrusted?.())
      return
    const branch = ctx.sessionManager.getBranch()
    const previews = sessionPreviews(branch)
    const attach = sourceReceiptsOnBranch(branch)
    if (!previews.size && !attach)
      return
    const messages = event.messages.map((message) => {
      if (message.role !== 'toolResult')
        return message
      const candidates = previews.get(message.toolCallId)
      const text = candidates && observationText(message)
      const record = text && candidates?.find(row => row.tool === message.toolName && observationId(row, text) === row.id)
      if (!record)
        return attach?.(message, message) ?? message
      let preview = cache.get(record)
      if (preview?.id !== record.id) {
        preview = { id: record.id, text: previewText(text, record.id, record.tool, record.direct, record.previewVersion ?? 1) }
        cache.set(record, preview)
      }
      const visible = { ...message, content: [{ type: 'text' as const, text: preview.text }] }
      return attach?.(message, visible) ?? visible
    })
    return { messages }
  })

  function archiveScript(ctx: ExtensionContext, id: string, text: string) {
    if (!largeText(text, PREVIEW_LIMIT) || !ctx.sessionManager.getSessionDir?.())
      return
    const root = current(ctx, id)
    if (root?.name !== ARCHITECT_CODEMODE || root.queriedArchive)
      return
    const archive = observationId({ scope: root.scope, root: id, call: id, tool: root.name }, text)
    const preview = previewText(text, archive, root.name)
    root.pending = { text, preview }
    return preview
  }

  function willPreviewRead(id: string, text: string) {
    const root = roots.get(id)
    return root?.name === 'read' && largeText(text, root.threshold)
  }

  return { archiveScript, willPreviewRead }
}
