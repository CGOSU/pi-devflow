import { ARCHITECT_READ_ONLY_TOOLS } from '../../src/tool-classification.ts'
import type { RuntimeStateView } from '../runtime-state.ts'
import { ARCHITECT_CODEMODE, architectReadGuidance, canUseArchitectCodemode, isArchitectInspectionTool, isDevflowEntry } from './architect-permissions.ts'
import { isRecord } from '../../src/value-guards.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

const ARCHITECT_ROLE = 'architect'
/** architect 允许的 task_workflow 动作由这一份定义同时驱动运行时边界与工具/交接指导。 */
export const ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS = ['plan', 'replan', 'status', 'request-replan', 'request-goal'] as const
export const ARCHITECT_ALLOWED_ACTIONS_TEXT = ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS.join('、')
const ALLOWED_TASK_WORKFLOW_ACTIONS = new Set<string>(ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS)
export { ARCHITECT_READ_ONLY_TOOLS }
export const ARCHITECT_STATIC_READ_ONLY_GUIDANCE
  = `approved local queries and ${ARCHITECT_CODEMODE} when available`

function architectBoundaryReason(allowedToolsText: string): string {
  return `[pi-init-architect-boundary] 本次调用未执行。${allowedToolsText}顶层可调用 switch_role 及 task_workflow 的 ${ARCHITECT_ALLOWED_ACTIONS_TEXT}。禁止运行项目代码、shell/bash、原生 codemode、browser、edit/write、初始化、协作、MCP（含只读包装）和未知工具。需要执行时请交给匹配角色。`
}

function taskWorkflowBoundaryReason(allowedToolsText: string): string {
  return `${architectBoundaryReason(allowedToolsText)} task_workflow 的其他动作（包括 complete、block、resume、retry、cancel）均被阻断。`
}
const NON_ARCHITECT_WORKFLOW_PLAN_REASON
  = '只有架构角色可以执行 task_workflow 的 plan/replan；请先调用 switch_role(role=architect)。'

function isTaskWorkflowAction(input: unknown): boolean {
  if (!isRecord(input))
    return false
  try {
    const action = (input as { action?: unknown }).action
    return typeof action === 'string' && ALLOWED_TASK_WORKFLOW_ACTIONS.has(action)
  }
  catch {
    return false
  }
}

function isArchitectOnlyWorkflowPlan(toolName: unknown, input: unknown): boolean {
  if (toolName !== 'task_workflow' || !isRecord(input)) {
    return false
  }
  const action = (input as { action?: unknown }).action
  return action === 'plan' || action === 'replan'
}

export function createArchitectBoundary(
  pi: ExtensionAPI,
  state: RuntimeStateView,
  getActiveRole: (ctx: ExtensionContext) => string | undefined,
  onBlocked?: (toolName: string, ctx: ExtensionContext) => void,
) {
  pi.on('tool_call', (event, ctx) => {
    const toolName = typeof event?.toolName === 'string' ? event.toolName : undefined
    const activeRole = getActiveRole(ctx)
    if (toolName === ARCHITECT_CODEMODE) {
      if (!event.parentToolCallId && activeRole === ARCHITECT_ROLE && canUseArchitectCodemode(state, pi, ctx))
        return
      return { block: true, reason: '[pi-init-architect-boundary] 架构只读脚本仅供职责已确认的架构师在正常规划时直接调用。' }
    }
    if (activeRole !== ARCHITECT_ROLE) {
      if (isArchitectOnlyWorkflowPlan(toolName, event?.input)) {
        return { block: true, reason: NON_ARCHITECT_WORKFLOW_PLAN_REASON }
      }
      return undefined
    }
    if (toolName && isArchitectInspectionTool(pi, toolName))
      return undefined
    if (!event.parentToolCallId && (toolName === 'switch_role' || (toolName === 'task_workflow' && isTaskWorkflowAction(event.input)))
      && isDevflowEntry(pi, toolName))
      return undefined

    if (toolName) {
      try {
        onBlocked?.(toolName, ctx)
      }
      catch {
        // Keep the architectural guard fail-closed even if state reporting fails.
      }
    }
    const allowedToolsText = architectReadGuidance(pi, state, ctx)
    return {
      block: true,
      reason: toolName === 'task_workflow'
        ? taskWorkflowBoundaryReason(allowedToolsText)
        : architectBoundaryReason(allowedToolsText),
    }
  })
}
