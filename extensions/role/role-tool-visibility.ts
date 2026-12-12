import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { isCoreReadOnlyTool } from '../../src/tool-classification.ts'
import { onLifecycleReset, type RuntimeStateView } from '../runtime-state.ts'
import { ARCHITECT_CODEMODE, architectCoreOnly, architectInspectionToolNames, architectToolSnapshot, canUseArchitectCodemode, isDevflowEntry } from './architect-permissions.ts'

type PrepareLoadout = NonNullable<ToolDefinition['prepareLoadout']>

// This changes the model's declarations only. Execution still goes through tool_call.
export function createRoleToolVisibility(
  pi: ExtensionAPI,
  state: RuntimeStateView,
  getActiveRole: (ctx: ExtensionContext) => string | undefined,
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
    const declared = loadout.declared.map(tool => tool.name)
    if (!context || state.runtimeDisposed || getActiveRole(context) !== 'architect')
      return declared.includes(ARCHITECT_CODEMODE) ? { hiddenDeclarations: [ARCHITECT_CODEMODE] } : undefined

    const snapshot = architectToolSnapshot(pi)
    if (!snapshot) {
      if (!warned) {
        warned = true
        context.ui.notify('暂时无法核对工具来源，架构师工具调用已阻止。下次将重新检查。', 'warning')
      }
      return { hiddenDeclarations: declared }
    }
    // getActiveTools() still reflects the previous selection during prepareLoadout.
    const registry = { ...snapshot, getActiveTools: () => declared }
    const controls = state.userStopRequested ? ['task_workflow'] : ['switch_role', 'task_workflow']
    const visible = new Set(controls.filter(name => isDevflowEntry(registry, name)))
    if (!state.roleRecoveryPending && !state.roleRecoveryPersistenceFailed) {
      const coreOnly = architectCoreOnly(state)
      for (const name of architectInspectionToolNames(registry)) {
        if (!coreOnly || isCoreReadOnlyTool(name))
          visible.add(name)
      }
      if (canUseArchitectCodemode(state, registry, context))
        visible.add(ARCHITECT_CODEMODE)
    }
    return { hiddenDeclarations: declared.filter(name => !visible.has(name)) }
  }
}
