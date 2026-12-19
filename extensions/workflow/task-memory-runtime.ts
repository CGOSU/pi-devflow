import { workflowHandoffMessageOnBranch } from './workflow-session-adapter.ts'
import { rejectTaskSources } from './workflow-supervisor.ts'
import { WORKFLOW_REPLAN_MESSAGE_TYPE, WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { nestedToolSettlement } from '../session/general-tool-settlement.ts'
import { isRecord } from '../../src/value-guards.ts'
import { toolResultFacts } from '../../src/tool-result.ts'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from '@earendil-works/pi-coding-agent'
import { applyParsedTaskCheckpoint, createTaskMemory, recordTaskObservations, parseTaskMemory, parseTaskCheckpoint, taskMemoryScope, taskMemoryError, type TaskMemory, type TaskObservation, type TaskSourceVersion, parseTaskMemoryIdentity } from '../../src/task-memory.ts'
import { sameWorkflowHandoffIdentity, workflowHandoffIdentity } from '../../src/workflow-handoff.ts'
import type { WorkflowHandoffIdentity } from '../../src/workflow-types.ts'
import { firstPolicyMatch, hasRecoveryGate, onEvents, type RuntimeStateView } from '../runtime-state.ts'
import { fingerprint } from '../diagnostics/handoff-tool-diagnostics.ts'
import { TASK_MEMORY_ENTRY, TASK_MEMORY_MESSAGE, TASK_MEMORY_LIMITS, TASK_OBSERVATION_DERIVATION } from '../../src/task-memory-protocol.ts'
import type { TaskMemoryParseResult } from '../../src/task-memory-parsing.ts'

type Entry = ReturnType<ExtensionContext['sessionManager']['getBranch']>[number]
type MemoryBinding = { source: (message: object, ctx: ExtensionContext) => WorkflowHandoffIdentity | undefined }
export type TaskMemoryView = { status: 'available' | 'legacy' | 'unavailable', memory?: TaskMemory, reason?: string, applicability?: 'historical' | 'matches-checkpoint-files' | 'changed' | 'unverified', evidence?: TaskEvidence[] }
export function bounded(text: string, maximum: number) {
  if (text.length <= maximum)
    return text
  const marker = '\n[中间省略；可按来源读取]\n'
  const head = Math.floor((maximum - marker.length) / 2)
  return text.slice(0, head) + marker + text.slice(-(maximum - marker.length - head))
}
export function contentText(content: unknown) {
  return Array.isArray(content) ? content.filter(item => item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : ''
}
function excludedProgressSources(branch: Entry[]) {
  const excluded = new Set<string>()
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message.role === 'toolResult' && toolResultFacts(entry.message).failed)
      excluded.add(entry.id)
  }
  return excluded
}
// SDK-assigned identity of a source; stable across plugin versions, unlike derived summaries and fingerprints.
const OBSERVATION_SOURCE_FIELDS = ['id', 'messageEntryId', 'toolCallId', 'toolName'] as const
function sameObservationSource(actual: TaskObservation, expected: TaskObservation) {
  return OBSERVATION_SOURCE_FIELDS.every(key => actual[key] === expected[key])
}
export function createTaskMemoryRuntime(pi: ExtensionAPI, state: RuntimeStateView, binding: MemoryBinding, onFailure?: (ctx: ExtensionContext) => void, historicalEvidence?: (ctx: ExtensionContext, id: string, dependencies: string[]) => TaskEvidence | undefined, onProgress?: (ctx: ExtensionContext) => void) {
  const failures = new Set<string>()
  const stopped = new Set<string>()
  const noticed = new Set<string>()
  // A task stops once per memory failure; the user's "continue" accepts running without saved memory.
  // After that, a repeated failure warns once per continue instead of stopping again: a damaged snapshot
  // that stopped on every continue would leave the task impossible to resume.
  function suspend(ctx: ExtensionContext, reason = 'TASK_MEMORY_UNAVAILABLE', firstStopNotice?: string) {
    const resolved = identity(ctx)
    const key = resolved.ok
      ? resolved.value && scope(ctx, resolved.value)
      : JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId(), state.workflowState?.workflowId, state.workflowState?.planVersion, state.workflowState?.recoveryGeneration, state.workflowState?.currentTaskId])
    if (!key)
      return
    if (!stopped.has(key)) {
      stopped.add(key)
      if (firstStopNotice)
        ctx.ui.notify(firstStopNotice, 'warning')
      onFailure?.(ctx)
      return
    }
    const notice = JSON.stringify([key, state.userStopGeneration])
    if (state.userStopRequested || noticed.has(notice))
      return
    noticed.add(notice)
    ctx.ui.notify(`任务记忆仍不可用（${reason}）：已按你的继续执行，不再自动停止；此后的进展可能无法作为可恢复记忆保存。可用 /devflow workflow status 核对，需要中止请说“停止工作”。`, 'warning')
  }
  function identity(ctx: ExtensionContext): TaskMemoryParseResult<WorkflowHandoffIdentity | undefined> {
    const workflow = ctx.isProjectTrusted() ? state.workflowState : undefined
    if (!workflow || workflow.sessionId !== ctx.sessionManager.getSessionId())
      return { ok: true, value: undefined }
    const current = workflowHandoffIdentity(workflow)
    if (current)
      return { ok: true, value: current }
    // Without a current task, several tasks may be blocked; the memory to show is the one recorded most recently.
    const candidates = new Set(workflow.currentTaskId
      ? [workflow.currentTaskId]
      : workflow.tasks.filter(item => item.status === 'in_progress' || item.status === 'blocked').map(item => item.id))
    if (!candidates.size)
      return { ok: true, value: undefined }
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
      if (entry.type !== 'custom' || entry.customType !== TASK_MEMORY_ENTRY)
        continue
      const raw = isRecord(entry.data) && isRecord(entry.data.identity) ? entry.data.identity : undefined
      if (!raw || raw.sessionId !== workflow.sessionId || raw.workflowId !== workflow.workflowId
        || raw.planVersion !== workflow.planVersion || typeof raw.taskId !== 'string' || !candidates.has(raw.taskId))
        continue
      return parseTaskMemoryIdentity(raw)
    }
    return { ok: true, value: undefined }
  }
  function scope(ctx: ExtensionContext, current: WorkflowHandoffIdentity) {
    return JSON.stringify([ctx.cwd, current])
  }
  const sourceObservation = readTaskSourceObservation
  // Same derivation: compare exactly, so an edited summary or outcome is rejected.
  // Older/unknown derivation: match the SDK identity only and return the re-derived observation,
  // so a plugin upgrade never turns a live task's memory into "source missing".
  function verifyObservations(branch: Entry[], items: Array<{ id: string, expected: TaskObservation | undefined }>, current: WorkflowHandoffIdentity, errorMessage: string, derivation: number | undefined, cache = new Map<string, TaskObservation | undefined>()): TaskObservation[] {
    const exact = derivation === TASK_OBSERVATION_DERIVATION
    return items.map(({ id, expected }) => {
      if (!cache.has(id))
        cache.set(id, sourceObservation(branch, id, current))
      const actual = cache.get(id)
      if (!actual || !expected || !(exact ? JSON.stringify(actual) === JSON.stringify(expected) : sameObservationSource(actual, expected))) {
        return taskMemoryError('TASK_MEMORY_SOURCE_MISSING', errorMessage)
      }
      return actual
    })
  }
  function load(ctx: ExtensionContext, current: WorkflowHandoffIdentity) {
    const branch = ctx.sessionManager.getBranch()
    let memory = createTaskMemory(current)
    let found = false
    let start = 0
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index]
      const raw = entry.type === 'custom' && entry.customType === TASK_MEMORY_ENTRY ? entry.data as Record<string, unknown> | undefined : undefined
      if (!raw?.identity || typeof raw.identity !== 'object' || taskMemoryScope(raw.identity as WorkflowHandoffIdentity) !== taskMemoryScope(current))
        continue
      const parsed = parseTaskMemory(raw)
      if (!parsed.ok)
        return taskMemoryError('TASK_MEMORY_SNAPSHOT_INVALID', '当前任务记忆快照损坏，不能跳过较新记录使用旧成果；' + parsed.code + '：' + parsed.message)
      const verified = verifyObservations(branch, parsed.value.observations.map(item => ({ id: item.id, expected: item })), current, '任务记忆来源不在当前branch或与原结果不一致', parsed.value.derivation)
      memory = { ...parsed.value, observations: verified }
      found = true
      if (memory.watermark) {
        const position = branch.findIndex(item => item.id === memory.watermark)
        if (position < 0 || position >= index)
          return taskMemoryError('TASK_MEMORY_SOURCE_MISSING', '任务记忆来源水位不可核对')
        start = position + 1
      }
      break
    }
    const observations: TaskObservation[] = []
    for (const entry of branch.slice(start)) {
      if (entry.type !== 'message' || entry.message.role !== 'toolResult')
        continue
      const observation = sourceObservation(branch, entry.id, current)
      if (observation)
        observations.push(observation)
    }
    const latest = observations.at(-1)
    const next = latest ? recordTaskObservations(memory, observations, latest.id) : memory
    return { memory: next, saved: memory, found, unsaved: observations.length }
  }
  function files(ctx: ExtensionContext, paths: string[]): TaskSourceVersion[] {
    if (paths.length > TASK_MEMORY_LIMITS.files)
      return taskMemoryError('TASK_MEMORY_FILES_INVALID', '声明的相关文件不能超过16个')
    const root = realpathSync(ctx.cwd)
    return [...new Set(paths)].sort().map((path) => {
      if (!path || isAbsolute(path))
        return taskMemoryError('TASK_MEMORY_FILES_INVALID', '版本核对仅接受项目相对文件路径')
      const absolute = realpathSync(resolve(root, path))
      const local = relative(root, absolute)
      if (local === '..' || local.startsWith('../') || isAbsolute(local) || !statSync(absolute).isFile() || statSync(absolute).size > 4 * 1024 * 1024)
        return taskMemoryError('TASK_MEMORY_FILES_INVALID', '文件超出项目或核对边界，不能声称版本匹配')
      return { path: local, hash: createHash('sha256').update(readFileSync(absolute)).digest('hex') }
    })
  }
  function persist(ctx: ExtensionContext, memory: TaskMemory) {
    try {
      pi.appendEntry(TASK_MEMORY_ENTRY, { ...memory, derivation: TASK_OBSERVATION_DERIVATION })
      failures.delete(scope(ctx, memory.identity))
    }
    catch {
      failures.add(scope(ctx, memory.identity))
      suspend(ctx, 'TASK_MEMORY_WRITE_FAILED', '任务记忆保存失败；原工具结果保留，自动推进已停止，不会重跑。')
      return taskMemoryError('TASK_MEMORY_WRITE_FAILED', '任务记忆未保存，不能确认进展已持久化')
    }
  }
  function fileApplicability(ctx: ExtensionContext, memory: TaskMemory): TaskMemoryView['applicability'] {
    if (!memory.checkpoint?.files?.length)
      return 'historical'
    try {
      return JSON.stringify(files(ctx, memory.checkpoint.files.map(item => item.path))) === JSON.stringify(memory.checkpoint.files) ? 'matches-checkpoint-files' : 'changed'
    }
    catch {
      return 'unverified'
    }
  }
  function read(ctx: ExtensionContext, evidenceIds: string[] = []): TaskMemoryView {
    const resolved = identity(ctx)
    if (!resolved.ok)
      return { status: 'unavailable', reason: 'TASK_MEMORY_SNAPSHOT_INVALID' }
    const current = resolved.value
    if (!current)
      return { status: 'legacy' }
    try {
      if (failures.has(scope(ctx, current)))
        return { status: 'unavailable', reason: 'TASK_MEMORY_WRITE_FAILED' }
      const { memory, found } = load(ctx, current)
      const applicability = fileApplicability(ctx, memory)
      if (evidenceIds.length > TASK_MEMORY_LIMITS.evidencePerRequest)
        return taskMemoryError('TASK_MEMORY_SOURCE_LIMIT', '一次最多读取8项来源')
      const branch = ctx.sessionManager.getBranch()
      const task = state.workflowState?.tasks.find(item => item.id === current.taskId)
      const evidence = evidenceIds.map((id) => {
        const dependency = state.workflowState?.tasks.find(source => source.status === 'completed' && task?.dependsOn?.includes(source.id) && source.verificationEvidenceIds?.includes(id))
        let sourceTaskId = sourceObservation(branch, id, current) ? current.taskId : undefined
        if (
          sourceTaskId === undefined
          && dependency
          && isSuccessfulTaskSource(branch, id, { ...current, taskId: dependency.id }, 'dependency')
        ) {
          sourceTaskId = dependency.id
        }
        if (sourceTaskId === undefined) {
          const historical = dependency ? undefined : historicalEvidence?.(ctx, id, task?.dependsOn ?? [])
          if (historical)
            return historical
          return taskMemoryError('TASK_MEMORY_SOURCE_MISSING', '只能读取当前任务或已完成直接依赖声明的真实验证来源；旧结果不构成当前执行授权')
        }
        const entry = branch.find(item => item.id === id)
        if (!entry || entry.type !== 'message' || entry.message.role !== 'toolResult')
          return taskMemoryError('TASK_MEMORY_SOURCE_MISSING', '来源不可读取')
        const text = contentText(entry.message.content)
        return { id, text: bounded(text, 4096), truncated: text.length > 4096, sourceTaskId, historical: true as const }
      })
      return { status: found || memory.observations.length ? 'available' : 'legacy', memory, applicability, ...(evidence.length ? { evidence } : {}) }
    }
    catch (error) {
      return { status: 'unavailable', reason: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'TASK_MEMORY_UNAVAILABLE' }
    }
  }
  function checkpointHistory(ctx: ExtensionContext, current: WorkflowHandoffIdentity) {
    const branch = ctx.sessionManager.getBranch()
    const history: TaskMemory[] = []
    const sources = new Map<string, TaskObservation | undefined>()
    for (const entry of branch) {
      const raw = entry.type === 'custom' && entry.customType === TASK_MEMORY_ENTRY ? entry.data as Record<string, unknown> | undefined : undefined
      if (!raw?.identity || typeof raw.identity !== 'object' || taskMemoryScope(raw.identity as WorkflowHandoffIdentity) !== taskMemoryScope(current))
        continue
      const parsed = parseTaskMemory(raw)
      if (!parsed.ok)
        return taskMemoryError('TASK_MEMORY_SNAPSHOT_INVALID', '当前任务的历史记忆快照损坏，无法核对已登记进展；' + parsed.code + '：' + parsed.message)
      const memory = parsed.value
      if (!memory.checkpoint)
        continue
      const verified = new Map(verifyObservations(
        branch,
        memory.checkpoint.accomplished.flatMap(item => item.evidenceIds).map(id => ({ id, expected: memory.observations.find(item => item.id === id) })),
        current,
        '历史进展来源不在当前branch或与原结果不一致',
        memory.derivation,
        sources,
      ).map(item => [item.id, item]))
      // Compare progress against re-derived sources: a fingerprint change must not look like a new fact.
      history.push({ ...memory, observations: memory.observations.map(item => verified.get(item.id) ?? item) })
    }
    return history
  }
  function checkpoint(ctx: ExtensionContext, submitted: WorkflowHandoffIdentity, input: unknown, expectedRevision: number | undefined, paths: string[] = []) {
    const resolved = identity(ctx)
    if (!resolved.ok)
      return taskMemoryError(resolved.code, resolved.message)
    const current = resolved.value
    const workflow = state.workflowState
    const task = workflow?.tasks.find(item => item.id === current?.taskId)
    if (!current)
      return taskMemoryError('TASK_MEMORY_IDENTITY_INVALID', '任务记忆缺少当前可信身份')
    const blocked = firstPolicyMatch([
      [!workflowHandoffMessageOnBranch(ctx, current), 'branch-anchor'],
      [!sameWorkflowHandoffIdentity(current, submitted), 'stale-identity'],
      [workflow?.status !== 'running', 'workflow-not-running'],
      [workflow?.handoff?.phase !== 'executing', 'handoff-not-executing'],
      [task?.status !== 'in_progress', 'task-not-executing'],
      [workflow?.workflowId !== current.workflowId || workflow?.planVersion !== current.planVersion || workflow?.recoveryGeneration !== current.recoveryGeneration, 'stale-workflow'],
      [hasRecoveryGate(state), 'recovery-pending'],
      [state.userStopRequested || state.runtimeDisposed || task?.outcomeUnknown, 'execution-stopped'],
      [state.activeRole?.role !== task?.role, 'role-mismatch'],
    ])
    if (blocked)
      return taskMemoryError('TASK_MEMORY_IDENTITY_INVALID', '任务记忆只能由当前真实执行者登记，不能沿用旧身份或解除恢复门：' + blocked)
    const { memory, found } = load(ctx, current)
    const revisionError = firstPolicyMatch([
      [expectedRevision === undefined, ['TASK_MEMORY_REVISION_REQUIRED', 'checkpoint缺少expectedMemoryRevision；当前可用expectedMemoryRevision=' + memory.revision + '。提交时仍会校验版本，不必为缺失字段重复查询status。'] as const],
      [!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0, ['TASK_MEMORY_REVISION_INVALID', 'expectedMemoryRevision必须是非负整数'] as const],
      [expectedRevision !== memory.revision, ['TASK_MEMORY_REVISION_STALE', '任务记忆已更新，checkpoint未保存；按需一次task_workflow(action="status", detail="full")核对最新checkpoint、剩余工作与revision，合并仍有效的进展后再提交，不只替换revision覆盖较新进展。'] as const],
    ])
    if (revisionError)
      return taskMemoryError(revisionError[0], revisionError[1])
    const parsed = parseTaskCheckpoint(input)
    if (!parsed.ok)
      return taskMemoryError(parsed.code, parsed.message)
    const ids = [...new Set(parsed.value.accomplished.flatMap(item => item.evidenceIds))]
    if (ids.length > TASK_MEMORY_LIMITS.pinnedObservations)
      return taskMemoryError('TASK_MEMORY_CHECKPOINT_INVALID', '关键证据引用不能超过32项')
    const branch = ctx.sessionManager.getBranch()
    const references = ids.map(id => memory.observations.find(item => item.id === id) ?? sourceObservation(branch, id, current))
      .filter(source => source !== undefined)
    if (references.length !== ids.length) {
      // A failed operation can be saved as history, but cannot earn a retry.
      const verified = new Set(references.filter(source => isSuccessfulTaskSource(branch, source.id, current)).map(source => source.id))
      return rejectTaskSources(
        'TASK_MEMORY_SOURCE_MISSING',
        '成果缺少当前branch中本任务的真实工具来源，checkpoint未保存；缺少有效ID时按需一次task_workflow(action="status", detail="sources")，从任务记忆observations取id并核对outcome与revision；勿猜造或用toolCallId、messageEntryId、外部观测归档ID替代。已有可核验来源可复用，不为补来源重放工具；checkpoint不是complete、block或交接的新增前置条件。',
        verified,
        ids.length - references.length,
      )
    }
    const restored = references.some(
      item => !memory.observations.some(previous => previous.id === item.id),
    )
      ? {
          ...memory,
          observations: [
            ...memory.observations
              .filter(item => !ids.includes(item.id))
              .slice(-TASK_MEMORY_LIMITS.recentObservations),
            ...references,
          ],
        }
      : memory
    const versions = paths.length ? files(ctx, paths) : memory.checkpoint?.files
    const checkpointData = versions
      ? { ...parsed.value, files: versions }
      : (() => {
          const { files: _omitted, ...rest } = parsed.value
          return rest
        })()
    const next = applyParsedTaskCheckpoint(restored, checkpointData, checkpointHistory(ctx, current), excludedProgressSources(ctx.sessionManager.getBranch()))
    if (next !== memory) {
      persist(ctx, { ...next, identity: current })
      if (next.progressRevision > memory.progressRevision)
        onProgress?.(ctx)
    }
    const applicability: TaskMemoryView['applicability'] = !next.checkpoint?.files?.length
      ? 'historical'
      : paths.length
        ? 'matches-checkpoint-files'
        : fileApplicability(ctx, next)
    const status: TaskMemoryView['status'] = found || next !== memory || next.observations.length ? 'available' : 'legacy'
    return { status, memory: next, applicability }
  }
  pi.on('turn_end', (event: TurnEndEvent, ctx) => {
    if (!ctx.isProjectTrusted() || state.runtimeDisposed || state.userStopRequested)
      return
    const resolved = identity(ctx)
    if (!resolved.ok) {
      suspend(ctx, resolved.code)
      return
    }
    const current = resolved.value
    const bound = binding.source(event.message, ctx)
    if (!current || !bound || !sameWorkflowHandoffIdentity(current, bound) || event.message.role !== 'assistant' || event.toolResultEntryIds.length !== event.toolResults.length)
      return
    try {
      const { memory, saved, found, unsaved } = load(ctx, current)
      // load() re-derives every result after the saved watermark, and batching them yields the same
      // memory as saving each turn; a snapshot only bounds that scan. Save the first one at once.
      if (memory !== saved && (!found || unsaved >= TASK_MEMORY_LIMITS.snapshotEveryResults))
        persist(ctx, { ...memory, identity: current })
    }
    catch (error) {
      failures.add(scope(ctx, current))
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'TASK_MEMORY_UNAVAILABLE'
      if (code !== 'TASK_MEMORY_WRITE_FAILED')
        suspend(ctx, code)
    }
  })
  function verificationSources(ctx: ExtensionContext, ids: string[], currentAttemptIds: readonly string[] = []) {
    const resolved = identity(ctx)
    if (!resolved.ok)
      return taskMemoryError(resolved.code, resolved.message)
    const current = resolved.value
    if (!current || !Array.isArray(ids) || ids.length < 1 || ids.length > TASK_MEMORY_LIMITS.evidencePerRequest || ids.some(id => typeof id !== 'string' || !id.trim()))
      return taskMemoryError('TASK_MEMORY_VERIFICATION_INVALID', '验证来源须为1至8个真实工具结果ID')
    if (currentAttemptIds.some(id => !ids.includes(id)))
      return taskMemoryError('TASK_MEMORY_VERIFICATION_INVALID', '补验来源必须包含在本任务声明的验证来源中')
    const branch = ctx.sessionManager.getBranch()
    const distinct = [...new Set(ids)]
    const verified = new Set<string>()
    let failedScope: 'task' | 'attempt' | undefined
    for (const id of distinct) {
      const scope = currentAttemptIds.includes(id) ? 'attempt' : 'task'
      if (isSuccessfulTaskSource(branch, id, current, scope))
        verified.add(scope + ':' + id)
      else
        failedScope ??= scope
    }
    if (failedScope)
      return rejectTaskSources('TASK_MEMORY_VERIFICATION_INVALID', failedScope === 'attempt'
        ? '补验必须引用当前尝试中可核验的成功工具结果'
        : '验证来源不存在、不属于当前任务或工具报告失败；不能将其记录为本任务成功验证', verified, distinct.length - verified.size)
    return distinct
  }
  let lastBoundary: string | undefined
  function boundarySummary(ctx: ExtensionContext, compacted = false) {
    const workflow = state.workflowState
    if (!workflow || !ctx.isProjectTrusted())
      return
    const current = workflowHandoffIdentity(workflow)
    const boundary = JSON.stringify([ctx.sessionManager.getSessionId(), current ?? [workflow.workflowId, workflow.planVersion, workflow.currentTaskId, workflow.recoveryGeneration]])
    if (!compacted && boundary === lastBoundary)
      return
    lastBoundary = boundary
    // A newly dispatched task message is not on the branch until before_agent_start finishes.
    // It has no prior task observations to restore; do not treat that SDK ordering as corruption.
    if (current && !workflowHandoffMessageOnBranch(ctx, current))
      return
    const memory = read(ctx)
    if (memory.status === 'unavailable')
      suspend(ctx, memory.reason)
    const content = taskMemoryText(memory)
    if (content)
      return { customType: TASK_MEMORY_MESSAGE, content, display: false, details: { summarizedToolCallIds: memory.status === 'available' ? memory.memory?.observations.map(item => item.toolCallId) ?? [] : [] } }
  }
  pi.on('before_agent_start', (_event, ctx) => {
    const message = boundarySummary(ctx)
    if (message)
      return { message }
  })
  pi.on('session_compact', (_event, ctx) => {
    const message = boundarySummary(ctx, true)
    // The SDK appends safely after a running turn's tool results, without starting another turn.
    if (message)
      pi.sendMessage(message, { triggerTurn: false })
  })
  function reset() {
    failures.clear()
    stopped.clear()
    noticed.clear()
    lastBoundary = undefined
  }
  onEvents(pi, ['session_start', 'session_tree', 'session_shutdown'], reset)
  return { read, checkpoint, verificationSources, suspend }
}
export type TaskMemoryRuntime = ReturnType<typeof createTaskMemoryRuntime>
export function taskMemoryText(view: TaskMemoryView, evidenceOnly = false) {
  if (view.status === 'unavailable')
    return '[任务记忆不可用] ' + view.reason + '；不能据此重跑副作用或声称成果已保存。'
  if (evidenceOnly && view.evidence?.length)
    return '[历史工具结果，仅供核对，不代表当前验证或执行授权]\n' + JSON.stringify({ evidence: view.evidence })
  if (!view.memory || (!view.memory.observations.length && !view.memory.checkpoint && !view.evidence?.length))
    return ''
  const memory = view.memory
  return '[任务工作记忆；历史观察不是当前执行授权]\n' + JSON.stringify({ revision: memory.revision, progressRevision: memory.progressRevision, taskId: memory.identity.taskId, checkpoint: memory.checkpoint, observations: memory.observations, omittedObservations: memory.omittedObservations, applicability: view.applicability, evidence: view.evidence }) + '\n来源ID取observations[].id（工具结果的session entry ID），不使用toolCallId或messageEntryId；已有可核验来源可复用。原结果可用 task_workflow(status, evidenceIds=[来源ID]) 定向读取，不必重跑。需要保留阶段进展时按需checkpoint，提交expectedMemoryRevision=' + memory.revision + '，不是complete、block或交接的新增前置条件；工具成功不等于测试或需求验收。matches-checkpoint-files仅表示声明文件与登记时一致，不证明完整依赖或测试当时版本。'
}
type BranchSourceIndex = {
  length: number
  lastEntry: Entry | undefined
  indexById: Map<string, number>
  ownerByCallId: Map<string, { ownerIndex: number, call: { type: 'toolCall', id: string, name: string, arguments: unknown } }>
  anchorAtOrBefore: Int32Array
  duplicateEntries: Set<string>
  invalidPairs: Set<string>
}
const branchSourceIndexCache = new WeakMap<Entry[], BranchSourceIndex>()

function getBranchSourceIndex(branch: Entry[]): BranchSourceIndex {
  const cached = branchSourceIndexCache.get(branch)
  const lastEntry = branch.length > 0 ? branch[branch.length - 1] : undefined
  if (cached && cached.length === branch.length && cached.lastEntry === lastEntry)
    return cached
  const indexById = new Map<string, number>()
  const ownerByCallId = new Map<string, { ownerIndex: number, call: { type: 'toolCall', id: string, name: string, arguments: unknown } }>()
  const anchorAtOrBefore = new Int32Array(branch.length)
  const duplicateEntries = new Set<string>()
  const invalidPairs = new Set<string>()
  const results = new Set<string>()
  let latestAnchor = -1
  let latestHandoff = -1
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i]
    if (entry.id !== undefined) {
      if (indexById.has(entry.id))
        duplicateEntries.add(entry.id)
      else
        indexById.set(entry.id, i)
    }
    anchorAtOrBefore[i] = latestAnchor
    if (entry.type === 'custom_message') {
      if (entry.customType === WORKFLOW_TASK_MESSAGE_TYPE)
        latestAnchor = i
      if (entry.customType === WORKFLOW_TASK_MESSAGE_TYPE || entry.customType === WORKFLOW_REPLAN_MESSAGE_TYPE)
        latestHandoff = i
    }
    else if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const id = entry.message.toolCallId
      const owner = ownerByCallId.get(id)
      if (!owner || owner.ownerIndex < latestHandoff || results.has(id))
        invalidPairs.add(id)
      results.add(id)
    }
    else if (entry.type === 'message' && entry.message.role === 'assistant' && Array.isArray(entry.message.content)) {
      for (const part of entry.message.content) {
        if (part && part.type === 'toolCall' && typeof part.id === 'string') {
          if (ownerByCallId.has(part.id) || latestHandoff !== latestAnchor)
            invalidPairs.add(part.id)
          ownerByCallId.set(part.id, { ownerIndex: i, call: part as { type: 'toolCall', id: string, name: string, arguments: unknown } })
        }
      }
    }
  }
  const index: BranchSourceIndex = { length: branch.length, lastEntry, indexById, ownerByCallId, anchorAtOrBefore, duplicateEntries, invalidPairs }
  branchSourceIndexCache.set(branch, index)
  return index
}

type SourceScope = 'task' | 'dependency' | 'attempt'
export function readTaskSourceObservation(branch: Entry[], id: string, current: WorkflowHandoffIdentity, scope: SourceScope = 'task'): TaskObservation | undefined {
  const indexed = getBranchSourceIndex(branch)
  let resultIndex = indexed.indexById.get(id) ?? -1
  if (resultIndex < 0 || branch[resultIndex]?.id !== id)
    resultIndex = branch.findIndex(entry => entry.id === id)
  const result = branch[resultIndex]
  if (!result || result.type !== 'message' || result.message.role !== 'toolResult')
    return undefined
  const message = result.message
  const indexedOwner = indexed.ownerByCallId.get(message.toolCallId)
  let ownerIndex = -1
  let call: { type: 'toolCall', id: string, name: string, arguments: unknown } | undefined
  if (indexedOwner && indexedOwner.ownerIndex < resultIndex) {
    const candidate = branch[indexedOwner.ownerIndex]
    if (candidate?.type === 'message' && candidate.message.role === 'assistant') {
      ownerIndex = indexedOwner.ownerIndex
      call = indexedOwner.call
    }
  }
  if (ownerIndex < 0) {
    for (let index = resultIndex - 1; index >= 0; index--) {
      const entry = branch[index]
      if (entry.type === 'message' && entry.message.role === 'assistant') {
        const found = entry.message.content.find(part => part.type === 'toolCall' && part.id === message.toolCallId)
        if (found && found.type === 'toolCall') {
          ownerIndex = index
          call = found as { type: 'toolCall', id: string, name: string, arguments: unknown }
          break
        }
      }
    }
  }
  if (ownerIndex < 0 || !call || call.name === 'task_workflow' || call.name === 'switch_role')
    return undefined
  const anchorIndex = indexed.anchorAtOrBefore[ownerIndex]
  const anchor = anchorIndex >= 0 ? branch[anchorIndex] : undefined
  const parsed = parseTaskMemoryIdentity(anchor?.type === 'custom_message' ? anchor.details : undefined)
  if (!parsed.ok)
    return undefined
  const details = parsed.value
  if (scope === 'attempt' && !sameWorkflowHandoffIdentity(details, current))
    return undefined
  if (taskMemoryScope(details) !== taskMemoryScope(current) && !(scope === 'dependency'
    && details.sessionId === current.sessionId && details.workflowId === current.workflowId && details.taskId === current.taskId
    && details.planVersion <= current.planVersion))
    return undefined
  const owner = branch[ownerIndex]
  const inputHash = fingerprint(call.arguments)
  const outputHash = fingerprint(message.content)
  if (!inputHash || !outputHash)
    return undefined
  const text = contentText(message.content)
  const { failed } = toolResultFacts(message)
  return { id, messageEntryId: owner.id, toolCallId: message.toolCallId, toolName: message.toolName, inputHash, outputHash, outcome: failed ? 'tool-error' : 'tool-ok', summary: bounded(text, TASK_MEMORY_LIMITS.observationSummary), truncated: text.length > TASK_MEMORY_LIMITS.observationSummary }
}
export type TaskEvidence = { id: string, text: string, truncated: boolean, sourceTaskId: string, historical: true, sourceSessionId?: string }

// A recorded observation can be inspected locally even when it cannot back a shared receipt.
export function isSuccessfulTaskSource(branch: Entry[], id: string, identity: WorkflowHandoffIdentity, scope: SourceScope = 'task') {
  const source = readTaskSourceObservation(branch, id, identity, scope)
  if (source?.outcome !== 'tool-ok' || [id, source.messageEntryId, source.toolCallId, source.toolName].some(value => typeof value !== 'string' || !value.trim()))
    return false
  const index = getBranchSourceIndex(branch)
  const pair = index.ownerByCallId.get(source.toolCallId)
  if (!pair || index.invalidPairs.has(source.toolCallId) || index.duplicateEntries.has(id)
    || index.duplicateEntries.has(source.messageEntryId) || pair.call.name !== source.toolName)
    return false
  const owner = branch[pair.ownerIndex]
  if (owner?.id !== source.messageEntryId || owner.type !== 'message' || owner.message.role !== 'assistant'
    || owner.message.stopReason !== 'toolUse' || owner.message.errorMessage)
    return false
  const entry = branch[index.indexById.get(id) ?? -1]
  if (entry?.type !== 'message' || entry.message.role !== 'toolResult' || !toolResultFacts(entry.message).confirmed)
    return false
  const { nestedCalls } = entry.message
  return nestedCalls === undefined || nestedToolSettlement(nestedCalls, source.toolCallId).ok
}
