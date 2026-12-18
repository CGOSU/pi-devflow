import { isAbsolute } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../../src/observation-tools.ts'
import { type EXTENSION_READ_ONLY_TOOLS, isArchitectReadOnlyTool, isCoreReadOnlyTool, resolveArchitectReadOnlyTools } from '../../src/tool-classification.ts'
import { isRecord } from '../../src/value-guards.ts'
import { workflowReplanIdentity } from '../../src/workflow.ts'
import { WORKFLOW_REPLAN_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { activeRoleMatches, isExecutionBlockedState, isWorkflowUnfinished, type RuntimeStateView } from '../runtime-state.ts'
import { replanForExtendedReads } from '../workflow/workflow-action-policy.ts'
import { branchContainsExactlyOneAnchor } from './role-context-protocol.ts'

export const ARCHITECT_CODEMODE = 'architect_codemode'
const REGISTRY_UNAVAILABLE = '暂时无法核对工具来源，架构师工具调用已阻止。'

type Tool = ReturnType<ExtensionAPI['getAllTools']>[number]
type Registry = Partial<Pick<ExtensionAPI, 'getAllTools'>>
export type ArchitectToolRegistry = Pick<ExtensionAPI, 'getAllTools' | 'getActiveTools' | 'getThinkingLevel'>
const fff = /^npm:@ff-labs\/pi-fff(?:@[^/]+)?$/
const graph = /^git:github\.com\/CGOSU\/pi-graph(?:\.git)?(?:@[^/]+)?$/
const queryProviders: Record<typeof EXTENSION_READ_ONLY_TOOLS[number], RegExp> = {
  ffgrep: fff,
  fffind: fff,
  graph_locate: graph,
  graph_inspect: graph,
  obs_recall: /^git:github\.com\/NVlabs\/SoL-Pi(?:\.git)?(?:@[^/]+)?$/,
}
const reserved = new Set([
  ARCHITECT_CODEMODE,
  'codemode',
  'bash',
  'powershell',
  'shell',
  'edit',
  'write',
  'browser',
  'switch_role',
  'task_workflow',
  'session_handoff',
  'init_project',
  'tool_search',
  'subtask',
  'agent_message',
])

// A tool author's hints alone never grant access. Match the host's exact registration
// path as well as the operator-approved tool name. Project files cannot opt in.
function trustedQueries(): Record<string, unknown> {
  const raw = process.env.PI_DEVFLOW_ARCHITECT_READ_TOOLS
  if (raw) {
    try {
      const tools: unknown = JSON.parse(raw)
      if (isRecord(tools))
        return tools
    }
    catch { /* Invalid configuration grants no extra permissions. */ }
  }
  return {}
}

function localQuery(tool: Tool, trusted: Record<string, unknown>, tools: Tool[]) {
  const { name, annotations, sourceInfo } = tool
  if (reserved.has(name) || /mcp/i.test(name) || tool.namespace || tool.reachesTools
    || tool.exposure === 'hidden' || sourceInfo?.path === 'builtin:mcp' || /mcp/i.test(sourceInfo?.source ?? '')
    || annotations?.readOnlyHint === false || annotations?.openWorldHint || annotations?.destructiveHint)
    return false
  if (isCoreReadOnlyTool(name))
    return !sourceInfo || sourceInfo.path === `builtin:${name}`
  if (name === DIRECT_OBSERVATION || OBSERVATION_TOOLS.some(query => query === name))
    return tool.exposure === (name === DIRECT_OBSERVATION ? 'model-only' : 'codemode')
      && annotations?.readOnlyHint === true && annotations.openWorldHint === false
      && typeof sourceInfo?.path === 'string' && isAbsolute(sourceInfo.path)
      && ['switch_role', 'task_workflow'].every(entry => devflowEntryPath(tools.find(item => item.name === entry)) === sourceInfo.path)
  if (sourceInfo?.scope !== 'user' || typeof sourceInfo.path !== 'string' || !isAbsolute(sourceInfo.path))
    return false
  if (Object.hasOwn(queryProviders, name) && queryProviders[name as keyof typeof queryProviders].test(sourceInfo.source))
    return true
  return annotations?.readOnlyHint === true && annotations.openWorldHint === false
    && Object.hasOwn(trusted, name) && trusted[name] === sourceInfo.path
}

export function architectInspectionToolNames(pi?: Registry): string[] {
  const tools = pi?.getAllTools?.() ?? []
  const trusted = trustedQueries()
  const allowed = tools.filter(tool => localQuery(tool, trusted, tools)).map(tool => tool.name)
  const names = resolveArchitectReadOnlyTools(allowed)
  // An override under a core name must not inherit the built-in's authority.
  return names.filter(name => !tools.some(tool => tool.name === name) || allowed.includes(name))
    .concat(allowed.filter(name => !isArchitectReadOnlyTool(name)))
}

export function isArchitectInspectionTool(pi: Registry, name: string) {
  if (!pi.getAllTools)
    return isArchitectReadOnlyTool(name)
  const tools = pi.getAllTools()
  const tool = tools.find(item => item.name === name)
  return tool ? localQuery(tool, trustedQueries(), tools) : isCoreReadOnlyTool(name)
}

// Scope this view to one synchronous decision. Re-read the registry after every
// await and for each nested invocation, even when tool call IDs are reused.
export function architectToolSnapshot(pi: ArchitectToolRegistry): ArchitectToolRegistry | undefined {
  if (!pi.getAllTools)
    return pi
  try {
    const tools = pi.getAllTools()
    return {
      getAllTools: () => tools,
      getActiveTools: pi.getActiveTools?.bind(pi),
      getThinkingLevel: pi.getThinkingLevel?.bind(pi),
    }
  }
  catch {
    return undefined
  }
}

export type ArchitectToolCheck = { registry: ArchitectToolRegistry, localQuery: boolean }

export function checkArchitectTool(pi: ArchitectToolRegistry, name: string): ArchitectToolCheck | { block: true, reason: string } {
  const registry = architectToolSnapshot(pi)
  if (!registry)
    return { block: true, reason: '[pi-init-architect-boundary] ' + REGISTRY_UNAVAILABLE }
  return { registry, localQuery: isArchitectInspectionTool(registry, name) }
}

function architectDirectQueries(pi: ArchitectToolRegistry, coreOnly: boolean) {
  const active = pi.getActiveTools?.()
  // Codemode's "only" mode can hide active tools. The host does not expose
  // the final merged declarations here. The sandbox has its own inventory.
  if (active?.includes('codemode'))
    return coreOnly ? '本轮可见的核心读取工具' : '本轮可见的查询工具'
  return architectInspectionToolNames(pi)
    .filter(name => (!active || active.includes(name)) && (!coreOnly || isCoreReadOnlyTool(name)))
    .filter(name => name !== DIRECT_OBSERVATION || observationRoute(pi, active, true) === DIRECT_OBSERVATION)
    .join('、') || '无'
}

function devflowEntryPath(tool?: Tool) {
  if (!tool?.sourceInfo?.path || tool.namespace || tool.reachesTools
    || tool.sourceInfo.path === 'builtin:mcp' || /mcp/i.test(tool.sourceInfo.source ?? ''))
    return undefined
  return tool.sourceInfo.path
}

// A different extension may register an existing name. Devflow's privileged
// entry points must share the registration source of its routing tools.
export function isDevflowEntry(pi: Pick<ExtensionAPI, 'getAllTools'>, name: string) {
  const tools = pi.getAllTools?.()
  if (!tools)
    return name === 'switch_role' || name === 'task_workflow'
  const tool = tools.find(tool => tool.name === name)
  if (!tool || !devflowEntryPath(tool))
    return false
  const anchor = name === 'switch_role' ? 'task_workflow' : 'switch_role'
  return tool.sourceInfo.path === tools.find(item => item.name === anchor)?.sourceInfo?.path
    && (name !== ARCHITECT_CODEMODE || tool.exposure === 'model-only')
}

function hasArchitectCodemode(pi: Pick<ExtensionAPI, 'getAllTools' | 'getActiveTools'>) {
  return pi.getActiveTools?.().includes(ARCHITECT_CODEMODE) && isDevflowEntry(pi, ARCHITECT_CODEMODE)
}

// Use the same inventory for declarations and execution. Code Mode's private
// tools are callable without being active. The standalone tool must be active.
export function observationRoute(pi: ArchitectToolRegistry, active: string[] | undefined, architect: boolean) {
  const script = architect ? ARCHITECT_CODEMODE : 'codemode'
  if (active?.includes(script) && OBSERVATION_TOOLS.every(name => isArchitectInspectionTool(pi, name))
    && (architect ? isDevflowEntry(pi, script) : pi.getAllTools().find(tool => tool.name === script)?.sourceInfo?.path === 'builtin:codemode'))
    return script
  if (active?.includes(DIRECT_OBSERVATION) && isArchitectInspectionTool(pi, DIRECT_OBSERVATION))
    return DIRECT_OBSERVATION
}

export function canUseArchitectQueries(state: RuntimeStateView, pi: ArchitectToolRegistry, ctx: ExtensionContext) {
  if (!ctx.isProjectTrusted() || isExecutionBlockedState(state) || state.activeRole?.role !== 'architect'
    || !activeRoleMatches(state, ctx, pi.getThinkingLevel()))
    return false
  const workflow = state.workflowState
  if (!isWorkflowUnfinished(workflow))
    return true
  if (replanForExtendedReads(state)?.phase !== 'queued' || workflow.sessionId !== ctx.sessionManager.getSessionId())
    return false
  const identity = workflowReplanIdentity(workflow)
  return Boolean(identity && branchContainsExactlyOneAnchor(ctx.sessionManager.getBranch(), WORKFLOW_REPLAN_MESSAGE_TYPE, identity))
}

export function canUseArchitectCodemode(state: RuntimeStateView, pi: ArchitectToolRegistry, ctx: ExtensionContext) {
  return hasArchitectCodemode(pi) && canUseArchitectQueries(state, pi, ctx)
}

export function architectCoreOnly(state: RuntimeStateView) {
  const workflow = state.workflowState
  return isExecutionBlockedState(state) || workflow?.status === 'paused'
    || (workflow?.status === 'replanning' && replanForExtendedReads(state)?.phase !== 'queued')
}

export function architectReadGuidance(pi: ArchitectToolRegistry, state: RuntimeStateView, ctx?: ExtensionContext, phase: 'current' | 'handoff' = 'current') {
  if (state.roleRecoveryPending || state.roleRecoveryPersistenceFailed)
    return '职责恢复完成前不能查询。'
  const registry = architectToolSnapshot(pi)
  if (!registry)
    return REGISTRY_UNAVAILABLE
  // A handoff is composed before dispatch. Describe the queries available once queued.
  const dispatching = phase === 'handoff' && replanForExtendedReads(state)
  const script = ctx && (phase === 'handoff'
    ? dispatching && ctx.isProjectTrusted() && hasArchitectCodemode(registry)
    : canUseArchitectCodemode(state, registry, ctx))
  const queries = architectDirectQueries(registry, !dispatching && architectCoreOnly(state))
  const label = phase === 'handoff' ? '本地只读补查' : '当前本地只读查询'
  return `${label}限于 ${queries}。` + (script ? `只读脚本可用 ${ARCHITECT_CODEMODE}。` : '')
}
