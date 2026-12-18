import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { DIRECT_OBSERVATION, OBSERVATION_TOOLS } from '../../src/observation-tools.ts'
import { isArchitectReadOnlyTool } from '../../src/tool-classification.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { ARCHITECT_CODEMODE } from './architect-permissions.ts'
import { type ContextGroup, type ContextMessage, identityMatches, isRecord } from './role-context-protocol.ts'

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
