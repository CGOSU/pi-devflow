import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../../src/observation-tools.ts'
import { isArchitectReadOnlyTool } from '../../src/tool-classification.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import type { RuntimeStateView } from '../runtime-state.ts'
import { ARCHITECT_CODEMODE } from './architect-permissions.ts'
import { isSameModel } from './model-preflight.ts'
import { type ContextGroup, type ContextMessage, identityMatches, isRecord } from './role-context-protocol.ts'
import type { roleHistoryWindows } from './role-context-reuse.ts'

// Check the actual conversation, including manual model changes. Thinking
// levels can vary within a single model's uninterrupted task sequence.
export function canContinueModelHistory(
  state: RuntimeStateView,
  ctx: ExtensionContext,
  messages: ContextMessage[],
  groups: ContextGroup[],
  windows: NonNullable<ReturnType<typeof roleHistoryWindows>>,
) {
  const workflow = state.workflowState
  const model = ctx.model
  if (!model?.provider || !model.id || !isSameModel(ctx, state.activeRole)
    || !workflow || workflow.status !== 'running' || workflow.planVersion !== 0
    || state.pendingWorkflowRecovery || state.userStopRequested)
    return false
  // Each normal completion advances the generation once. Recovery or a retry
  // breaks that sequence even if Pi has already compacted the earlier attempt.
  let generation = workflow.recoveryGeneration
  if (generation !== workflow.tasks.filter(task => task.status === 'completed').length)
    return false
  let observed = false
  for (let i = groups.length - 1; i >= 0; i--) {
    const index = groups[i].indices[0]
    const owner = messages[index]
    if (owner.role === 'assistant') {
      if (owner.provider !== model.provider || owner.model !== model.id)
        return false
      if (owner.stopReason !== 'error' && owner.stopReason !== 'aborted')
        observed = true
    }
    if (index < windows.first || owner.role !== 'custom' || owner.customType !== WORKFLOW_TASK_MESSAGE_TYPE)
      continue
    generation--
    if (!observed || (!windows.retained.has(index) && !windows.sharedReads.has(index))
      || !isRecord(owner.details) || owner.details.recoveryGeneration !== generation)
      return false
    observed = false
  }
  return (observed || generation < workflow.recoveryGeneration)
    && (generation === 0 || messages[0]?.role === 'compactionSummary')
}

// This classifies receipts already in Pi's visible history. It never grants
// access to a tool, opens an archive, or supplies evidence for the new task.
function readOnlyReceipt(result: Extract<ContextMessage, { role: 'toolResult' }>) {
  const facts = toolResultFacts(result)
  if (!facts.confirmed || !facts.complete || (isRecord(result.details) && result.details.calls !== undefined))
    return false
  if (result.toolName !== ARCHITECT_CODEMODE)
    return result.nestedCalls === undefined && (isArchitectReadOnlyTool(result.toolName) || result.toolName === DIRECT_OBSERVATION)
  const calls = result.nestedCalls?.calls
  return !!calls?.length && calls.every(call => call.status === 'ok'
    && (isArchitectReadOnlyTool(call.name) || OBSERVATION_TOOLS.some(name => name === call.name)))
}

export function shareableObservation(group: ContextGroup, messages: ContextMessage[], model: ExtensionContext['model'], planning: boolean) {
  const head = messages[group.indices[0]]
  if (head.role !== 'assistant' || !model?.provider || !model.id || head.provider !== model.provider || head.model !== model.id
    || group.failed || group.uncertain)
    return false
  if (!group.calls.length)
    return planning && head.stopReason === 'stop' && head.content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
  if (head.stopReason !== 'toolUse')
    return false
  const names = new Map(group.calls.map(call => [call.id, call.name]))
  return group.indices.slice(1).every((index) => {
    const result = messages[index]
    return result.role === 'toolResult' && names.get(result.toolCallId) === result.toolName && readOnlyReceipt(result)
  })
}

function workflowReceipt(group: ContextGroup, messages: ContextMessage[], action: string) {
  const [call] = group.calls
  const owner = messages[group.indices[0]]
  if (owner.role !== 'assistant' || owner.stopReason !== 'toolUse' || group.failed || group.uncertain
    || group.calls.length !== 1 || call.name !== 'task_workflow'
    || !isRecord(call.arguments) || call.arguments.action !== action)
    return
  const result = messages[group.lastIndex]
  if (result.role !== 'toolResult' || result.toolName !== call.name || result.toolCallId !== call.id)
    return
  const facts = toolResultFacts(result)
  if (facts.confirmed && facts.complete)
    return result.details
}

// An earlier dispatch may survive compression alongside the next workflow's
// planning. Require visible matching receipts, never reconstruct deleted text.
export function sharedPlanningRange(
  groups: ContextGroup[],
  messages: ContextMessage[],
  first: number,
  previous?: { index: number, workflowId: string },
) {
  const handoff = messages[first]
  if (handoff.role !== 'custom' || !isRecord(handoff.details))
    return
  const { sessionId, workflowId } = handoff.details
  const plan = groups.findLast(group => group.lastIndex < first && group.calls.some(call => call.name === 'task_workflow'))
  if (!plan || !identityMatches(workflowReceipt(plan, messages, 'plan'), { sessionId, workflowId, status: 'running', planVersion: 0, recoveryGeneration: 0 }))
    return
  const end = plan.indices[0]
  let start = 0
  if (previous) {
    const completion = groups.findLast(group => group.indices[0] > previous.index && group.lastIndex < end
      && identityMatches(workflowReceipt(group, messages, 'complete'), { sessionId, workflowId: previous.workflowId, status: 'completed' }))
    if (!completion)
      return
    start = completion.lastIndex + 1
  }
  for (; start < end; start++) {
    if (messages[start].role === 'user')
      return { start, end }
  }
}
