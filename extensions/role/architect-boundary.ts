import type { RuntimeStateView } from '../runtime-state.ts'
import { ARCHITECT_CODEMODE, type ArchitectToolCheck, architectReadGuidance, canUseArchitectCodemode, isDevflowEntry } from './architect-permissions.ts'
import { isRecord } from '../../src/value-guards.ts'
import type { ExtensionContext, ToolCallEvent } from '@earendil-works/pi-coding-agent'

/** architect 允许的 task_workflow 动作由这一份定义同时驱动运行时边界与工具/交接指导。 */
export const ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS = ['plan', 'replan', 'status', 'request-replan', 'request-goal'] as const
export const ARCHITECT_ALLOWED_ACTIONS_TEXT = ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS.join('、')
const ALLOWED_TASK_WORKFLOW_ACTIONS = new Set<string>(ARCHITECT_ALLOWED_TASK_WORKFLOW_ACTIONS)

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

export function guardArchitectToolCall(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  state: RuntimeStateView,
  architect?: ArchitectToolCheck,
) {
  const { toolName, input, parentToolCallId } = event
  if (toolName === ARCHITECT_CODEMODE) {
    if (!parentToolCallId && architect && canUseArchitectCodemode(state, architect.registry, ctx))
      return
    return { block: true, reason: '[pi-init-architect-boundary] 架构只读脚本仅供职责已确认的架构师在正常规划时直接调用。' }
  }
  if (!architect) {
    if (isArchitectOnlyWorkflowPlan(toolName, input))
      return { block: true, reason: NON_ARCHITECT_WORKFLOW_PLAN_REASON }
    return
  }
  if (architect.localQuery)
    return
  const control = toolName === 'switch_role' || (toolName === 'task_workflow' && isTaskWorkflowAction(input))
  if (!parentToolCallId && control && isDevflowEntry(architect.registry, toolName))
    return

  const guidance = architectReadGuidance(architect.registry, state, ctx)
  return {
    block: true,
    reason: toolName === 'task_workflow' ? taskWorkflowBoundaryReason(guidance) : architectBoundaryReason(guidance),
  }
}
