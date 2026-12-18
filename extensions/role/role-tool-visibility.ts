import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { DIRECT_OBSERVATION } from '../../src/observation-tools.ts'
import { isCoreReadOnlyTool } from '../../src/tool-classification.ts'
import { onLifecycleReset, type RuntimeStateView } from '../runtime-state.ts'
import { ARCHITECT_CODEMODE, architectCoreOnly, architectInspectionToolNames, type ArchitectToolRegistry, architectToolSnapshot, canUseArchitectQueries, isDevflowEntry, observationRoute } from './architect-permissions.ts'
import type { RoleRuntime } from './role-runtime.ts'

type PrepareLoadout = NonNullable<ToolDefinition['prepareLoadout']>

// Keep the host's order and other extensions' restrictions. Either role may
// need the standalone archive tool when its own script is turned off.
function executionDeclarations(declared: string[], registry: ArchitectToolRegistry | undefined, trusted: boolean, shared: boolean) {
  const hidden = declared.filter((name) => {
    if (name === ARCHITECT_CODEMODE)
      return !shared || !registry || !isDevflowEntry(registry, name)
    if (name === DIRECT_OBSERVATION)
      return !trusted || !registry || (observationRoute(registry, declared, false) !== name
        && (!shared || observationRoute(registry, declared, true) !== name))
    return false
  })
  return hidden.length ? { hiddenDeclarations: hidden } : undefined
}

// This changes the model's declarations only. Execution still goes through tool_call.
export function createRoleToolVisibility(
  pi: ExtensionAPI,
  state: RuntimeStateView,
  runtime: Pick<RoleRuntime, 'activeRoleFor' | 'sharesArchitectModel'>,
): PrepareLoadout {
  let context: ExtensionContext | undefined
  let applied = new WeakSet<Parameters<PrepareLoadout>[0]>()
  let warned = false
  onLifecycleReset(pi, () => {
    context = undefined
  }, { branchMove: 'changed-or-undefined' })
  pi.on('before_agent_start', (_event, ctx) => {
    context = ctx
    applied = new WeakSet()
    warned = false
  })

  return (loadout) => {
    // Pi passes the same object to every active hook in one loadout build.
    if (applied.has(loadout))
      return
    applied.add(loadout)
    // getActiveTools() still reflects the previous selection during prepareLoadout.
    const declared = loadout.declared.map(tool => tool.name)
    const role = context && !state.runtimeDisposed ? runtime.activeRoleFor(context)?.role : undefined
    const trusted = context?.isProjectTrusted() ?? true
    const shared = !!context && trusted && !state.runtimeDisposed && !state.userStopRequested
      && !state.workflowRestoreError && !state.pendingWorkflowRecovery && !state.roleRecoveryPersistenceFailed
      && state.workflowState?.status !== 'paused' && state.workflowState?.status !== 'replanning'
      && runtime.sharesArchitectModel(context, role)
    const registry = role === 'architect' || shared || declared.includes(DIRECT_OBSERVATION) ? architectToolSnapshot(pi) : undefined
    if (!context || role !== 'architect')
      return executionDeclarations(declared, registry, trusted, shared)
    if (!registry) {
      if (!warned) {
        warned = true
        context.ui.notify('暂时无法核对工具来源，架构师工具调用已阻止。下次将重新检查。', 'warning')
      }
      return { hiddenDeclarations: declared }
    }
    if (shared && canUseArchitectQueries(state, registry, context)
      && isDevflowEntry(registry, 'switch_role') && isDevflowEntry(registry, 'task_workflow'))
      return executionDeclarations(declared, registry, trusted, true)
    const controls = state.userStopRequested ? ['task_workflow'] : ['switch_role', 'task_workflow']
    const visible = new Set(controls.filter(name => isDevflowEntry(registry, name)))
    if (!state.roleRecoveryPending && !state.roleRecoveryPersistenceFailed) {
      const coreOnly = architectCoreOnly(state)
      for (const name of architectInspectionToolNames(registry)) {
        if (name !== DIRECT_OBSERVATION && (!coreOnly || isCoreReadOnlyTool(name)))
          visible.add(name)
      }
      if (canUseArchitectQueries(state, registry, context)) {
        if (isDevflowEntry(registry, ARCHITECT_CODEMODE))
          visible.add(ARCHITECT_CODEMODE)
        if (observationRoute(registry, declared, true) === DIRECT_OBSERVATION)
          visible.add(DIRECT_OBSERVATION)
      }
    }
    return { hiddenDeclarations: declared.filter(name => !visible.has(name)) }
  }
}
