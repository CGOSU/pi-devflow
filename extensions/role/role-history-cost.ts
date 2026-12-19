import { DEFAULT_COMPACTION_SETTINGS, estimateTokens, type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { PREVIEW_LIMIT } from '../../src/observation-text.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { getNextWorkflowTask } from '../../src/workflow-queries.ts'
import type { WorkflowState } from '../../src/workflow-types.ts'
import { type ContextMessage, isManagedHandoffMessage, isRecord } from './role-context-protocol.ts'

type Model = NonNullable<ExtensionContext['model']>
const SHORT_RUN_LIMIT = 15
const REQUIRED_RETURN = 1.2
const decisions = new WeakMap<SessionEntry, { model: string, full: boolean }>()

// Assume the retained input has to be rebuilt cold at the handoff. Compare
// that premium with repeated cache reads avoided over the entire role run.
export function isolationPays(turns: number, input: number, removed: number, cost: Model['cost']) {
  if (turns <= SHORT_RUN_LIMIT || removed <= 0 || removed >= input)
    return false
  const saved = turns * removed * cost.cacheRead
  const rebuild = (input - removed) * (cost.input - cost.cacheRead)
  return saved >= REQUIRED_RETURN * rebuild
}

// Count only completed, same-model attempts on this branch. Stop at the
// first dispatch in this run, even when projecting its last task on reload.
function typicalTurns(branch: SessionEntry[], start: SessionEntry, role: string, model: Model) {
  const samples: number[] = []
  let task: { workflowId: string, taskId: string, turns: number } | undefined
  for (const entry of branch) {
    if (entry === start)
      break
    if (entry.type === 'custom_message' && entry.customType === WORKFLOW_TASK_MESSAGE_TYPE) {
      const identity = entry.details
      if (!isRecord(identity) || typeof identity.workflowId !== 'string' || typeof identity.taskId !== 'string')
        return
      task = { workflowId: identity.workflowId, taskId: identity.taskId, turns: 0 }
    }
    if (!task)
      continue
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const message = entry.message
      if (message.provider !== model.provider || message.model !== model.id)
        task = undefined
      else if (message.usage?.totalTokens > 0 && message.stopReason !== 'error' && message.stopReason !== 'aborted')
        task.turns++
    }
    else if (entry.type === 'custom' && entry.customType === 'pi-init-workflow' && isRecord(entry.data)) {
      const snapshot = entry.data
      if (snapshot.workflowId !== task.workflowId || !Array.isArray(snapshot.tasks))
        task = undefined
      else if (snapshot.currentTaskId !== task.taskId) {
        const id = task.taskId
        if (task.turns && snapshot.tasks.some(t => t.id === id && t.role === role && t.status === 'completed'))
          samples.push(task.turns)
        task = undefined
      }
    }
  }
  if (!samples.length)
    return 0
  samples.sort((a, b) => a - b)
  return (samples[Math.floor(samples.length / 2)] + samples[Math.floor((samples.length - 1) / 2)]) / 2
}

function remainingTasks(workflow: WorkflowState, role: string) {
  const plan = { ...workflow, currentTaskId: undefined, tasks: workflow.tasks.map(task => ({ ...task })) }
  let task = plan.tasks.find(t => t.id === workflow.currentTaskId)
  let count = 0
  while (task?.role === role) {
    count++
    task.status = 'completed'
    task = getNextWorkflowTask(plan)
  }
  return count
}

type HistoryEstimate = {
  workflow: WorkflowState
  role: string
  model: Model
  branch: SessionEntry[]
  messages: ContextMessage[]
  kept: Set<number>
  retained: Set<number>
  anchor: number
}

export function preferFullHistory({ workflow, role, model, branch, messages, kept, retained, anchor }: HistoryEstimate) {
  try {
    const { cost, contextWindow } = model
    if (!cost || !Number.isFinite(cost.input) || !Number.isFinite(cost.cacheRead) || cost.input <= cost.cacheRead
      || cost.cacheRead < 0 || !Number.isFinite(contextWindow) || model.api === 'pi-virtual')
      return false
    let first = anchor
    let finished = 0
    for (let i = anchor - 1; i >= 0; i--) {
      if (!isManagedHandoffMessage(messages[i]))
        continue
      if (!retained.has(i))
        break
      first = i
      finished++
    }
    const start = messages[first]
    if (start.role !== 'custom' || !isRecord(start.details) || typeof start.details.handoffId !== 'string')
      return false
    const handoffId = start.details.handoffId
    const boundary = branch.findLast(entry => entry.type === 'compaction' || entry.type === 'context_edit'
      || (entry.type === 'custom_message' && entry.customType === WORKFLOW_TASK_MESSAGE_TYPE
        && isRecord(entry.details) && entry.details.handoffId === handoffId))
    if (boundary?.type !== 'custom_message')
      return false
    // Keep only a mode bit and a model key. A branch reset, edit or native
    // compaction cannot import a decision from a different dispatch.
    const key = JSON.stringify([model.provider, model.id, role])
    const cached = decisions.get(boundary)
    if (cached?.model === key)
      return cached.full
    let input = 0
    let removed = 0
    let tail = 0
    let fullSize = 0
    for (let i = 0; i <= first; i++) {
      const message = messages[i]
      const size = estimateTokens(message)
      fullSize += size
      if (message.role === 'assistant' && message.usage && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
        input = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
        tail = message.usage.output
      }
      else {
        tail += size
      }
      if (i < first && !kept.has(i))
        removed += message.role === 'toolResult' ? Math.min(size, PREVIEW_LIMIT / 4) : size
    }
    // The preceding role may itself have seen a shorter projection.
    const projected = Math.max(input + tail, fullSize)
    if (!Number.isFinite(projected) || input <= 0 || projected >= contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens)
      return false
    const typical = typicalTurns(branch, boundary, role, model)
    if (typical === undefined)
      return false
    const full = !isolationPays(typical * (finished + remainingTasks(workflow, role)), input, removed, cost)
    decisions.set(boundary, { model: key, full })
    return full
  }
  catch {
    // Estimation is optional. Keep the verified role projection on failure.
    return false
  }
}
