import { hash } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext, ToolExecutionEndEvent } from '@earendil-works/pi-coding-agent'
import { isRecord } from '../src/value-guards.ts'
import { OBSERVATION_TOOLS } from '../src/observation-tools.ts'
import { ARCHIVE_LIMIT, PREVIEW_LIMIT, previewText } from '../src/observation-text.ts'
import { isArchitectReadOnlyTool } from '../src/tool-classification.ts'
import { workflowActionIdentity, workflowHandoffIdentity, workflowReplanIdentity } from '../src/workflow-handoff.ts'
import { activeRoleMatches, isExecutionBlockedState, onLifecycleReset, type RuntimeStateView } from './runtime-state.ts'
import { ARCHITECT_CODEMODE, architectToolSnapshot, canUseArchitectCodemode, isArchitectInspectionTool } from './role/architect-permissions.ts'
import { workflowRunBinding } from './workflow/workflow-tool-binding.ts'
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

function largeText(text: string) {
  if (text.length > ARCHIVE_LIMIT || text.length * 3 <= PREVIEW_LIMIT)
    return false
  const bytes = Buffer.byteLength(text)
  return bytes > PREVIEW_LIMIT && bytes <= ARCHIVE_LIMIT
}

function accessScope(pi: ExtensionAPI, state: RuntimeStateView, ctx: ExtensionContext) {
  if (!ctx.isProjectTrusted?.() || isExecutionBlockedState(state) || state.workflowState?.status === 'paused')
    return
  const session = ctx.sessionManager.getSessionId()
  if (!session || (state.activeRole && !activeRoleMatches(state, ctx, pi.getThinkingLevel())))
    return
  const role = state.activeRole?.role
  const script = role === 'architect' ? ARCHITECT_CODEMODE : NATIVE
  if (!pi.getActiveTools?.().includes(script))
    return
  const registry = architectToolSnapshot(pi)
  if (!registry || !OBSERVATION_TOOLS.every(name => isArchitectInspectionTool(registry, name)))
    return
  if (script === ARCHITECT_CODEMODE
    ? !canUseArchitectCodemode(state, registry, ctx)
    : registry.getAllTools().find(t => t.name === NATIVE)?.sourceInfo?.path !== 'builtin:codemode')
    return
  const workflow = state.workflowState
  if (workflow && workflow.sessionId !== session)
    return
  const scope = hash('sha256', JSON.stringify([ctx.cwd, session, role, workflowActionIdentity(workflow), workflowHandoffIdentity(workflow), workflowReplanIdentity(workflow), workflow?.currentTaskId]))
  return { scope, script }
}

export function registerObservations(pi: ExtensionAPI, state: RuntimeStateView) {
  const binding = workflowRunBinding(state)
  type Root = {
    name: string
    scope: string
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
    if (root && root.stop === state.userStopGeneration && !binding.stale(root.run, ctx)
      && accessScope(pi, state, ctx)?.scope === root.scope)
      return root
  }

  pi.on('tool_call', (event, ctx) => {
    const { toolCallId: id, toolName: name, parentToolCallId: parent } = event
    if (parent) {
      if (roots.has(parent) && (OBSERVATION_TOOLS.some(tool => tool === name) || observes(name, event.input)))
        children.set(id, { parent, name })
      return
    }
    if (!id || !observes(name, event.input))
      return
    const access = accessScope(pi, state, ctx)
    if (access && (!scripts.has(name) || access.script === name))
      roots.set(id, { name, scope: access.scope, run: binding.capture(ctx), stop: state.userStopGeneration, nestedCount: 0 })
  })

  registerObservationTools(pi, (ctx, callId, name) => {
    const query = children.get(callId)
    children.delete(callId)
    const root = query && roots.get(query.parent)
    return () => {
      if (!query || query.name !== name || !root || !scripts.has(root.name) || current(ctx, query.parent) !== root)
        throw new Error('归档查询需要有效的 Code Mode 父调用。')
      return root.scope
    }
  })

  // Only the end event includes changes from all tool_result handlers, including
  // redactions. No intermediate result is persisted or substituted in QuickJS.
  pi.on('tool_execution_end', async (event, ctx) => {
    const { toolCallId: id, toolName: name, parentToolCallId: parent } = event
    const child = children.get(id)
    children.delete(id)
    try {
      if (event.isError !== false || (parent && (child?.parent !== parent || child.name !== name)))
        return
      const rootId = parent ?? id
      const root = roots.get(rootId)
      if (!root || (parent ? !scripts.has(root.name) : root.name !== name))
        return
      const result = scriptInput(event)
      const text = name === ARCHITECT_CODEMODE ? root.pending?.text : result
      if (!text || !largeText(text) || (name === ARCHITECT_CODEMODE && result !== root.pending?.preview) || current(ctx, rootId) !== root)
        return
      const storage = parent || name === ARCHITECT_CODEMODE ? 'file' : 'session'
      const record = observationRecord({ scope: root.scope, root: rootId, call: id, tool: name }, text, storage)
      if (storage === 'file') {
        await writeObservation(ctx, record.id, text)
        if (current(ctx, rootId) !== root)
          return
      }
      // Reuse the archive entry for TUI rendering. No extra history entries or
      // changes to the tool's content, details, schema or provider-facing preview.
      if (!parent) {
        const preview = root.pending?.preview ?? previewText(text, record.id, name)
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
    const previews = sessionPreviews(ctx.sessionManager.getBranch())
    if (!previews.size)
      return
    const messages = event.messages.map((message) => {
      if (message.role !== 'toolResult')
        return message
      const candidates = previews.get(message.toolCallId)
      if (!candidates)
        return message
      const text = observationText(message)
      const record = text && candidates.find(row => row.tool === message.toolName && observationId(row, text) === row.id)
      if (!record)
        return message
      let preview = cache.get(record)
      if (preview?.id !== record.id) {
        preview = { id: record.id, text: previewText(text, record.id, record.tool) }
        cache.set(record, preview)
      }
      return { ...message, content: [{ type: 'text' as const, text: preview.text }] }
    })
    return { messages }
  })

  function archiveScript(ctx: ExtensionContext, id: string, text: string) {
    if (!largeText(text) || !ctx.sessionManager.getSessionDir?.())
      return
    const root = current(ctx, id)
    if (root?.name !== ARCHITECT_CODEMODE)
      return
    const archive = observationId({ scope: root.scope, root: id, call: id, tool: root.name }, text)
    const preview = previewText(text, archive, root.name)
    root.pending = { text, preview }
    return preview
  }

  function willPreviewRead(id: string, text: string) {
    return roots.get(id)?.name === 'read' && largeText(text)
  }

  return { archiveScript, willPreviewRead }
}
