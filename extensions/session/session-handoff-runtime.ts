import { notifyWorkflow } from '../workflow/workflow-store.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../../src/workflow-protocol.ts'
import { textOf } from '../../src/error-utils.ts'
import { randomUUID } from 'node:crypto'
import type { ToolSettlement } from './general-tool-settlement.ts'
import { registerGeneralSessionHandoff } from './general-session-handoff-runtime.ts'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { createGeneralSessionTransfer, generalOutgoingTransfer } from './general-session-transfer.ts'
import { displayTaskPauseReason } from '../workflow/workflow-pause-labels.ts'
import {
  abortPreparedTransfer,
  cancelTransferUnderLock,
  commitTransferDecision,
  readHandoffArchive as readArchive,
  readHandoffArchiveCached as readArchiveCached,
  replaceHandoffSession,
  runTransferAbandonPreflight,
  verifyTargetActivationDecision,
  withTransferLock,
  type TransferCoordinationKey,
} from './session-replacement.ts'
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { cloneState } from '../../src/workflow.ts'
import type { WorkflowState } from '../../src/workflow-types.ts'
import { hydrateWorkflowState } from '../../src/workflow-hydration.ts'
import { buildSessionHandoff, sessionHandoffPreview, handoffBoundary, handoffHash, handoffEnvelope, resolveHandoffSnapshot, sessionHandoffSeed, importedWorkflow, workflowContentHash, SESSION_HANDOFF_ENTRY, SESSION_HANDOFF_ACTIVATE, SESSION_HANDOFF_REVIEW, SESSION_HANDOFF_PENDING, SESSION_HANDOFF_IMPORTED, type SessionHandoffPacket, type SessionHandoffSnapshot } from '../../src/session-handoff.ts'
import { firstPolicyMatch, isExecutionBlockedState, isWorkflowUnfinished, type ExtensionRuntimeState } from '../runtime-state.ts'
import { isRecord } from '../role/role-context-protocol.ts'
import { bounded, isSuccessfulTaskSource, contentText } from '../workflow/task-memory-runtime.ts'
import { parseTaskMemoryIdentity } from '../../src/task-memory.ts'
import { TASK_MEMORY_LIMITS } from '../../src/task-memory-protocol.ts'
import type { TaskEvidence } from '../workflow/task-memory-runtime.ts'
import { showCapacityHandoffHint } from '../role/role-context-capacity.ts'
import { getSessionEntries } from './session-entries.ts'

type Outgoing = {
  version: 1
  kind: 'outgoing'
  id: string
  workflowId: string
  sourceSessionId: string
  phase: 'prepared' | 'cancelled'
  contentHash: string
  packetHash: string
}
type Incoming<T = unknown> = {
  version: 1
  kind: 'incoming'
  id: string
  workflowId: string
  sourceSessionId: string
  targetSessionId: string
  sourceFile: string
  projectRoot: string
  contentHash: string
  packetHash: string
  packet: T
}
type HandoffReadiness
  = | { ok: true, workflow: WorkflowState }
    | { ok: false, code: string, message: string }
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
function parseOutgoing(data: unknown): Outgoing | undefined {
  if (!isRecord(data))
    return
  const { version, kind, id, workflowId, sourceSessionId, phase, contentHash, packetHash } = data
  if (
    version !== 1
    || kind !== 'outgoing'
    || !nonempty(id)
    || !nonempty(workflowId)
    || !nonempty(sourceSessionId)
    || !nonempty(contentHash)
    || !nonempty(packetHash)
    || (phase !== 'prepared' && phase !== 'cancelled')
  )
    return
  return {
    ...data,
    version,
    kind,
    id,
    workflowId,
    sourceSessionId,
    phase,
    contentHash,
    packetHash,
  }
}
// The source lock is session-wide, even on a branch with no loaded workflow.
// Select the latest intent before validating so corruption cannot revive an older record.
function findOutgoing(entries: readonly SessionEntry[], sessionId: string, workflowId?: string) {
  return entries.findLast(
    entry =>
      entry.type === 'custom'
      && entry.customType === SESSION_HANDOFF_ENTRY
      && isRecord(entry.data)
      && entry.data.kind === 'outgoing'
      && (entry.data.sourceSessionId === sessionId
        || !nonempty(entry.data.sourceSessionId)
        || (workflowId !== undefined && entry.data.workflowId === workflowId)),
  )
}
function latestOutgoing(ctx: ExtensionContext, workflow: WorkflowState | undefined) {
  const sessionId = ctx.sessionManager.getSessionId()
  return findOutgoing(
    getSessionEntries(ctx),
    sessionId,
    workflow?.sessionId === sessionId ? workflow.workflowId : undefined,
  )
}
export function outgoingTransfer(ctx: ExtensionContext, workflow: WorkflowState | undefined) {
  const general = generalOutgoingTransfer(ctx)
  if (general)
    return general
  const entry = latestOutgoing(ctx, workflow)
  if (entry?.type !== 'custom')
    return
  const intent = parseOutgoing(entry.data)
  if (intent?.phase !== 'cancelled' || intent.sourceSessionId !== ctx.sessionManager.getSessionId())
    return entry
}
function transferKey(
  sourceFile: string,
  sourceSessionId: string,
  intentId: string,
): TransferCoordinationKey {
  return { sourceFile, customType: SESSION_HANDOFF_ENTRY, sourceSessionId, intentId }
}
function incomingEntry(ctx: ExtensionContext) {
  return ctx.sessionManager
    .getBranch()
    .findLast(
      entry =>
        entry.type === 'custom'
        && entry.customType === SESSION_HANDOFF_ENTRY
        && isRecord(entry.data)
        && entry.data.kind === 'incoming',
    )
}
function parseIncoming(data: unknown, sessionId: string): Incoming | undefined {
  if (!isRecord(data))
    return
  const {
    version,
    kind,
    id,
    workflowId,
    sourceSessionId,
    targetSessionId,
    sourceFile,
    projectRoot,
    contentHash,
    packetHash,
    packet,
  } = data
  if (
    version !== 1
    || kind !== 'incoming'
    || !nonempty(id)
    || !nonempty(workflowId)
    || !nonempty(sourceSessionId)
    || !nonempty(targetSessionId)
    || targetSessionId !== sessionId
    || sourceSessionId === targetSessionId
    || !nonempty(sourceFile)
    || !nonempty(projectRoot)
    || !nonempty(contentHash)
    || !nonempty(packetHash)
    || !isRecord(packet)
    || handoffHash(packet) !== packetHash
  )
    return
  return {
    version,
    kind,
    id,
    workflowId,
    sourceSessionId,
    targetSessionId,
    sourceFile,
    projectRoot,
    contentHash,
    packetHash,
    packet,
  }
}
function incomingTransfer(ctx: ExtensionContext): Incoming | undefined {
  const entry = incomingEntry(ctx)
  return entry?.type === 'custom'
    ? parseIncoming(entry.data, ctx.sessionManager.getSessionId())
    : undefined
}
function sourceManager(record: Incoming, ctx: ExtensionContext, read = readArchive) {
  if (realpathSync(ctx.cwd) !== record.projectRoot)
    throw new Error('交接项目已变化')
  const archive = read(record.sourceFile, record.projectRoot, record.sourceSessionId)
  if (!archive.ok)
    throw new Error(archive.code + ': ' + archive.message)
  const manager = archive.value
  if (
    manager.getSessionId() !== record.sourceSessionId
    || realpathSync(manager.getCwd()) !== record.projectRoot
  )
    throw new Error('来源session或项目不符')
  const packet = resolveHandoffSnapshot(record.packet, manager.getEntries())
  const intent = findOutgoing(manager.getEntries(), record.sourceSessionId, record.workflowId)
  const lock = intent?.type === 'custom' ? parseOutgoing(intent.data) : undefined
  if (
    lock?.phase !== 'prepared'
    || lock.id !== record.id
    || lock.sourceSessionId !== record.sourceSessionId
    || lock.workflowId !== record.workflowId
    || lock.contentHash !== record.contentHash
    || lock.packetHash !== record.packetHash
    || packet.workflow.sessionId !== record.sourceSessionId
    || packet.workflow.workflowId !== record.workflowId
    || packet.workflowHash !== record.contentHash
  )
    throw new Error('来源队列尚未冻结或交接记录不匹配')
  return { manager, packet }
}
export function createSessionHandoff(pi: ExtensionAPI, state: ExtensionRuntimeState, deps: {
  persist: (next: WorkflowState, ctx: ExtensionContext) => void
  restore: (ctx: ExtensionContext) => void
  schedule: (ctx: ExtensionContext) => Promise<import('../workflow/dispatch-outcome.ts').DispatchOutcome>
  toolsSettled: (ctx: ExtensionContext) => boolean
  generalToolsSettled: (ctx: ExtensionContext, preparingId?: string) => ToolSettlement
}) {
  const generalHandoff = registerGeneralSessionHandoff(pi, state, deps.generalToolsSettled)
  const generalTransfer = createGeneralSessionTransfer(pi, state, { read: generalHandoff.read, toolsSettled: deps.generalToolsSettled })
  let switching = false
  let confirming = false
  let activating = false
  function checkReady(ctx: ExtensionContext): HandoffReadiness {
    const fail = (code: string, message: string): HandoffReadiness => ({ ok: false, code, message })
    const current = state.workflowState
    const failure = firstPolicyMatch<readonly [string, string]>([
      [!ctx.isProjectTrusted(), ['PROJECT_UNTRUSTED', '当前项目尚未受信任，不能交接。']],
      [!ctx.isIdle(), ['AGENT_BUSY', '当前执行尚未结束，请等待本轮结束后再交接。']],
      [ctx.hasPendingMessages(), ['MESSAGES_PENDING', '仍有排队消息，请先处理后再交接。']],
      [ctx.signal?.aborted, ['CONTEXT_ABORTED', '当前运行已中止，请先核对会话状态。']],
      [state.agentRunActive, ['AGENT_BUSY', 'Agent仍在运行，请等待本轮结束后再交接。']],
      [state.userStopRequested, ['USER_STOPPED', '用户停止保护仍生效，请先核对停止原因；交接不能解除停止。']],
      [state.runtimeDisposed, ['CONTEXT_INACTIVE', '当前上下文已失效，请在有效会话中核对交接状态。']],
      [state.roleRecoveryPersistenceFailed, ['ROLE_RECOVERY_PERSIST_FAILED', '职责恢复记录保存失败，请先处理持久化错误；未确认前不能交接或继续执行。']],
      [state.roleRecoveryPending, ['ROLE_RECOVERY_PENDING', '职责恢复尚未确认；先用 switch_role 确认原执行职责，manual 模式无法验证时由用户执行 /devflow role <职责>。确认后等待本轮结束，再执行 /devflow fresh；原阻塞保持，不需要 retry/resume 或重跑业务。']],
      [state.workflowRestoreError, [state.workflowRestoreError?.code ?? '', `工作流恢复失败：${state.workflowRestoreError?.message}；请按原恢复入口核对，不能通过交接绕过。`]],
      [state.pendingWorkflowRecovery, ['WORKFLOW_RECOVERY_PENDING', '工作流恢复尚未持久化，请先核对恢复结果，不重试或重放业务。']],
      [state.workflowDispatchInFlight || state.internalContinuationPending, ['CONTINUATION_PENDING', '任务派发或内部续接尚未结束，请等待本轮结束后再交接。']],
      [Object.keys(state.sessionRoleConfigOverrides).length > 0, ['UNSAVED_CONFIG', '存在会话临时模型配置，请保存所需配置或撤销覆盖后再交接。']],
    ])
    if (failure)
      return fail(failure[0], failure[1])
    if (!current || current.sessionId !== ctx.sessionManager.getSessionId())
      return fail('WORKFLOW_SESSION_MISMATCH', '工作流与当前会话不匹配，请先核对原工作流的恢复状态。')
    if (!handoffBoundary(current)) {
      const boundary = firstPolicyMatch<readonly [string, string]>([
        [current.pauseReason === SESSION_HANDOFF_PENDING, ['TRANSFER_PENDING', '来源已冻结，请先核对已有交接目标，不重复创建会话。']],
        [current.pendingRevision, ['REPLAN_PENDING', '工作流仍有待处理的重规划，请按原流程到达交付物边界后再交接。']],
        [current.tasks.some(task => task.outcomeUnknown), ['OUTCOME_UNKNOWN', '任务结果未知，请先核对实际副作用并按原恢复入口处理；不能为交接清除未知状态或重放业务。']],
        [current.currentTaskId || current.tasks.some(task => task.status === 'in_progress'), ['ACTIVE_TASK', '当前任务仍在执行；checkpoint 只保存进展，不会暂停任务。用户明确要求交接且工具已结束、结果已知时，由当前执行角色用 task_workflow(action=block) 如实暂停未完成任务；本轮结束后再执行 /devflow fresh，不伪造 complete。']],
        [current.handoff || current.tasks.some(task => task.delegation && ['spawning', 'running', 'stop-requested'].includes(task.delegation.status)), ['HANDOFF_ACTIVE', '任务交接或委派仍在进行，请先等待执行结束并核对结果。']],
      ]) ?? ['WORKFLOW_BOUNDARY_REQUIRED', '当前工作流尚未到达可交接边界；需已有完成交付物，且后续任务可派发或已在结果已知的 task-blocked 状态暂停。']
      return fail(boundary[0], boundary[1])
    }
    return deps.toolsSettled(ctx) ? { ok: true, workflow: current } : fail('TOOLS_UNSETTLED', '仍有未结束的工具或无法确认的工具结果，请先核对结果；不要为交接重放工具。')
  }
  const ready = (ctx: ExtensionContext) => checkReady(ctx).ok
  function beforeDispatch(ctx: ExtensionContext) {
    const current = state.workflowState
    const lock = outgoingTransfer(ctx, current)
    if (lock) {
      // Block other branches without stamping this transfer onto an unrelated workflow.
      const sameWorkflow = lock.customType !== SESSION_HANDOFF_ENTRY
        || (current && isRecord(lock.data) && lock.data.workflowId === current.workflowId)
      if (current && sameWorkflow && current.pauseReason !== SESSION_HANDOFF_PENDING) {
        const frozen = cloneState(current)
        frozen.status = 'paused'
        frozen.pauseReason = SESSION_HANDOFF_PENDING
        frozen.taskPauseReason = '此队列已发起跨session交接；旧会话只读，不自动重派。请查看目标会话或核对交接结果。'
        try {
          deps.persist(frozen, ctx)
        }
        catch {
          state.workflowRestoreError = { code: 'SESSION_TRANSFER_LOCK_PERSIST_FAILED', message: '旧会话交接冻结状态未确认保存，禁止派发或执行' }
          ctx.ui.notify(state.workflowRestoreError.message, 'error')
        }
      }
      return true
    }
    // Capacity is advisory: never pause the queue or consult stale usage.
    // Only this existing safety gate may expose the manual workflow entry.
    if (ready(ctx) && ctx.sessionManager.getSessionFile?.())
      showCapacityHandoffHint(ctx, state)
    return false
  }
  async function activate(ctx: ExtensionContext, id: string, hash: string) {
    if (activating)
      return
    const record = incomingTransfer(ctx)
    if (!record || record.id !== id || record.packetHash !== hash || !ctx.isProjectTrusted() || !ctx.isIdle() || ctx.hasPendingMessages())
      return
    activating = true
    const generation = state.roleContextGeneration
    try {
      if (realpathSync(ctx.cwd) !== record.projectRoot)
        throw new Error('交接项目已变化')
      const key = transferKey(record.sourceFile, record.sourceSessionId, record.id)
      const next = await withTransferLock(key, () => {
        if (state.runtimeDisposed || state.roleContextGeneration !== generation)
          return undefined
        const decisionCheck = verifyTargetActivationDecision(key, record.targetSessionId)
        if (!decisionCheck.ok)
          throw new Error(decisionCheck.message)
        const { packet } = sourceManager(record, ctx)
        if (!state.workflowState) {
          deps.restore(ctx)
          if (!state.workflowState && !state.workflowRestoreError && !state.pendingWorkflowRecovery) {
            const hasSeed = ctx.sessionManager.getBranch().some(entry => entry.type === 'message' && entry.message.role === 'user')
            if (!hasSeed)
              throw new Error('交接正文尚未完整保存，不能自动激活')
            deps.persist(importedWorkflow(packet, record.targetSessionId), ctx)
          }
        }
        const current = state.workflowState
        if (!current || current.workflowId !== record.workflowId || current.sessionId !== record.targetSessionId
          || current.pauseReason !== SESSION_HANDOFF_IMPORTED)
          return undefined
        const expected = importedWorkflow(packet, record.targetSessionId)
        if (workflowContentHash(current) !== workflowContentHash(expected))
          throw new Error('导入的任务或约束已变化，未自动激活')
        if (state.roleRecoveryPersistenceFailed || state.pendingWorkflowRecovery || state.workflowRestoreError || state.userStopRequested)
          throw new Error('恢复或停止守卫未解除')
        const nextState = cloneState(current)
        if (packet.workflow.pauseReason === 'task-blocked') {
          nextState.status = 'paused'
          nextState.pauseReason = 'task-blocked'
          nextState.taskPauseReason = packet.workflow.taskPauseReason
          delete nextState.continuation
        }
        else {
          nextState.status = 'running'
          delete nextState.pauseReason
          delete nextState.taskPauseReason
          nextState.continuation = { kind: 'schedule', phase: 'pending', reason: 'resume' }
        }
        const targetFile = ctx.sessionManager.getSessionFile?.()
        const committed = commitTransferDecision(key, {
          decision: 'activated',
          targetSessionId: record.targetSessionId,
          ...(targetFile ? { targetFile } : {}),
        })
        if (!committed.ok)
          throw new Error(committed.message)
        deps.persist(nextState, ctx)
        return nextState
      })
      if (!next)
        return
      if (next.status === 'running')
        await deps.schedule(ctx)
      if (state.runtimeDisposed || state.roleContextGeneration !== generation)
        return
      notifyWorkflow(ctx, next.pauseReason === 'task-blocked'
        ? '已完整转移工作流；原阻塞任务和原因保留，未重试或派发。核对阻塞原因后使用 /devflow workflow retry <taskId> 按原流程恢复。'
        : '已核对会话交接；任务派发仍遵循当前职责与恢复守卫，历史验证不是本session重跑。', 'info')
    }
    catch (error) {
      if (state.runtimeDisposed || state.roleContextGeneration !== generation)
        return
      const action = state.workflowState?.pauseReason === SESSION_HANDOFF_IMPORTED || !state.workflowState
        ? '修复原因后在此会话执行 /devflow workflow fresh 重新核对，不重复新建'
        : '请查看当前工作流状态并按原恢复流程处理，不重复创建session'
      ctx.ui.notify('交接未确认，旧队列保持冻结；' + action + '：' + (textOf(error)), 'warning')
    }
    finally {
      activating = false
    }
  }
  pi.on('message_end', async (event, ctx) => {
    if (event.message.role !== 'custom' || event.message.customType !== SESSION_HANDOFF_ACTIVATE || !isRecord(event.message.details))
      return
    const { id, hash } = event.message.details
    if (typeof id === 'string' && typeof hash === 'string')
      await activate(ctx, id, hash)
  })
  async function fresh(ctx: ExtensionCommandContext) {
    const unfinished = isWorkflowUnfinished(state.workflowState)
    // A historical import does not own future ordinary handoffs after that workflow has ended.
    const workflowImport = !state.workflowState && getSessionEntries(ctx).some(e => e.type === 'custom' && e.customType === SESSION_HANDOFF_ENTRY && isRecord(e.data) && e.data.kind === 'incoming')
    if (generalTransfer.blocked(ctx) || (!unfinished && !workflowImport && !outgoingTransfer(ctx, state.workflowState))) {
      await generalTransfer.fresh(ctx)
      return
    }
    await workflowFresh(ctx)
  }
  async function workflowFresh(ctx: ExtensionCommandContext) {
    const entry = incomingEntry(ctx)
    const incoming = entry?.type === 'custom' ? parseIncoming(entry.data, ctx.sessionManager.getSessionId()) : undefined
    if (entry && !incoming) {
      ctx.ui.notify('[TRANSFER_INVALID] 交接记录身份或内容不匹配，未重新创建session。', 'warning')
      return
    }
    if (incoming && (!state.workflowState || state.workflowState.pauseReason === SESSION_HANDOFF_IMPORTED)) {
      await activate(ctx, incoming.id, incoming.packetHash)
      return
    }
    if (incoming && state.workflowState?.pauseReason === 'task-blocked') {
      try {
        const { packet } = sourceManager(incoming, ctx)
        if (workflowContentHash(state.workflowState) === workflowContentHash(importedWorkflow(packet, incoming.targetSessionId))) {
          ctx.ui.notify('此阻塞工作流已转移，未重复创建session；核对原阻塞原因后执行 /devflow workflow retry <taskId>。', 'info')
          return
        }
      }
      catch (error) {
        ctx.ui.notify('交接来源未确认，未重复创建session：' + String(error), 'warning')
        return
      }
    }
    const outgoing = latestOutgoing(ctx, state.workflowState)
    if (outgoing?.type === 'custom') {
      const pending = parseOutgoing(outgoing.data)
      if (!pending || pending.sourceSessionId !== ctx.sessionManager.getSessionId()) {
        ctx.ui.notify('[TRANSFER_INVALID] 来源工作流交接冻结记录损坏，无法安全核对或放弃；来源保持冻结。', 'error')
        return
      }
      if (pending.phase === 'prepared' || state.workflowState?.pauseReason === SESSION_HANDOFF_PENDING) {
        await resolveStalledTransfer(ctx, pending, outgoing.id)
        return
      }
    }
    if (switching || confirming) {
      ctx.ui.notify('[TRANSFER_BUSY] 交接预览或会话切换正在进行，请等待结果。', 'warning')
      return
    }
    const readiness = checkReady(ctx)
    if (!readiness.ok) {
      ctx.ui.notify(`[${readiness.code}] ${readiness.message}`, 'warning')
      return
    }
    if (outgoingTransfer(ctx, readiness.workflow)) {
      ctx.ui.notify('[TRANSFER_PENDING] 来源已冻结，请先核对已有交接目标，不重复创建会话。', 'warning')
      return
    }
    if (typeof ctx.newSession !== 'function') {
      ctx.ui.notify('[NEW_SESSION_UNAVAILABLE] 当前宿主未提供新建会话入口，未开始交接。', 'warning')
      return
    }
    const resolvedSourceFile = ctx.sessionManager.getSessionFile?.()
    if (!resolvedSourceFile) {
      ctx.ui.notify('当前session未持久化，不能安全交接。', 'warning')
      return
    }
    const current = readiness.workflow
    let snapshot: SessionHandoffSnapshot
    let packet: SessionHandoffPacket
    let seed: string
    try {
      snapshot = buildSessionHandoff(current, ctx.sessionManager.getBranch(), resolvedSourceFile, incoming ? sourceManager(incoming, ctx).packet : undefined)
      packet = handoffEnvelope(snapshot, randomUUID())
      seed = sessionHandoffSeed(packet, snapshot, resolvedSourceFile)
    }
    catch (error) {
      ctx.ui.notify(String(error), 'warning')
      return
    }
    const projectRoot = realpathSync(ctx.cwd)
    const sourceLeaf = ctx.sessionManager.getLeafId()
    const sourceStateHash = handoffHash(current)
    const generation = state.roleContextGeneration
    if (!ctx.hasUI) {
      ctx.ui.notify('需要交互式预览确认，未开始交接。', 'warning')
      return
    }
    confirming = true
    try {
      if (!await ctx.ui.confirm('预览工作流短上下文交接', sessionHandoffPreview(snapshot, packet)))
        return
      const confirmedReadiness = checkReady(ctx)
      if (!confirmedReadiness.ok) {
        ctx.ui.notify(`[${confirmedReadiness.code}] ${confirmedReadiness.message} 确认期间状态已变化，未开始交接。`, 'warning')
        return
      }
      if (state.roleContextGeneration !== generation || ctx.sessionManager.getLeafId() !== sourceLeaf
        || handoffHash(state.workflowState) !== sourceStateHash) {
        ctx.ui.notify('确认期间工作流或来源状态已变化，未开始交接。', 'warning')
        return
      }
    }
    finally {
      confirming = false
    }
    try {
      const archive = readArchive(resolvedSourceFile, projectRoot, current.sessionId)
      if (!archive.ok)
        throw new Error(archive.code + ': ' + archive.message)
      const source = archive.value
      const saved = source.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === 'pi-init-workflow')
      if (source.getSessionId() !== current.sessionId || realpathSync(source.getCwd()) !== projectRoot
        || saved?.type !== 'custom' || !isRecord(saved.data) || saved.data.workflowId !== current.workflowId
        || saved.data.recoveryGeneration !== current.recoveryGeneration || !hydrateWorkflowState(saved.data).ok
        || workflowContentHash(saved.data) !== workflowContentHash(snapshot.workflow))
        throw new Error('来源文件与当前项目/任务快照不一致')
    }
    catch (error) {
      ctx.ui.notify('未开始交接：' + String(error), 'warning')
      return
    }
    const packetHash = handoffHash(packet)
    const intent: Outgoing = { version: 1, kind: 'outgoing', id: randomUUID(), workflowId: current.workflowId, sourceSessionId: current.sessionId, phase: 'prepared', contentHash: workflowContentHash(snapshot.workflow), packetHash }
    const frozen = cloneState(current)
    frozen.status = 'paused'
    frozen.pauseReason = SESSION_HANDOFF_PENDING
    frozen.taskPauseReason = '跨session交接已准备；旧队列冻结，只读保留。交接ID：' + intent.id
    try {
      if ('snapshot' in packet)
        pi.appendEntry(SESSION_HANDOFF_ENTRY, { version: 1, kind: 'snapshot', id: packet.snapshot.id, packet: snapshot })
      pi.appendEntry(SESSION_HANDOFF_ENTRY, intent)
      deps.persist(frozen, ctx)
    }
    catch (error) {
      ctx.ui.notify('交接保存未确认，未创建新session；请检查来源记录：' + String(error), 'error')
      return
    }
    switching = true
    ctx.ui.notify('交接意图已保存，正在新建session；若结果不明，旧队列不会自动恢复或重复派发。', 'info')
    try {
      await replaceHandoffSession(ctx, { sourceFile: resolvedSourceFile, setup: async (manager) => {
        if (realpathSync(manager.getCwd()) !== projectRoot)
          throw new Error('目标项目不匹配')
        const record: Incoming<SessionHandoffPacket> = { version: 1, kind: 'incoming', id: intent.id, workflowId: intent.workflowId, sourceSessionId: intent.sourceSessionId, targetSessionId: manager.getSessionId(), sourceFile: resolvedSourceFile, projectRoot, contentHash: intent.contentHash, packetHash, packet }
        manager.appendCustomEntry(SESSION_HANDOFF_ENTRY, record)
        manager.appendMessage({ role: 'user', content: seed, timestamp: Date.now() })
        manager.appendCustomEntry('pi-init-workflow', importedWorkflow(snapshot, record.targetSessionId))
      }, activate: async (freshContext) => {
        await freshContext.sendMessage({ customType: SESSION_HANDOFF_ACTIVATE, content: '核对已确认的跨session交接', display: false, details: { id: intent.id, hash: packetHash } }, { triggerTurn: false })
      },
      // A confirmed cancellation before setup leaves the original context valid.
      async cancel() {
        await abortPreparedTransfer(transferKey(resolvedSourceFile, intent.sourceSessionId, intent.id), () => {
          pi.appendEntry(SESSION_HANDOFF_ENTRY, { ...intent, phase: 'cancelled' })
        })
        const restored = cloneState(current)
        if (restored.pauseReason !== 'task-blocked') {
          restored.status = 'paused'
          restored.pauseReason = SESSION_HANDOFF_REVIEW
          restored.taskPauseReason = '新session创建已取消，可重试fresh或resume留在当前会话。'
        }
        deps.persist(restored, ctx)
        ctx.ui.notify(displayTaskPauseReason(restored) ?? '新session创建已取消；原任务阻塞和原因保留，可重试fresh。', 'info')
      }, uncertain() {
        console.warn('[pi-devflow] session交接结果未确认；旧队列保持冻结。请核对目标；若确认未创建，可在原会话再次执行 /devflow fresh 选择放弃交接。')
      } })
    }
    catch {
      // Replacement may already have happened: never touch captured pi/ctx or unfreeze the source.
      console.warn('[pi-devflow] session交接结果未确认；旧队列保持冻结。请检查当前session的交接记录；若确认未创建，可在原会话再次执行 /devflow fresh 选择放弃交接。')
    }
    finally {
      switching = false
    }
  }
  // Exit for a frozen source whose transfer never reached a target (newSession failed before setup,
  // or the freeze itself could not be saved). Only an explicit user confirmation abandons it; a found
  // or unverified target freezes the source, and target activation shares this lock and decision record.
  async function resolveStalledTransfer(ctx: ExtensionCommandContext, intent: Outgoing, entryId: string) {
    const blocked = firstPolicyMatch<string>([
      [switching || confirming, '[TRANSFER_BUSY] 交接预览或会话切换正在进行，请等待结果。'],
      [!ctx.isProjectTrusted() || !ctx.isIdle() || ctx.hasPendingMessages() || state.agentRunActive, '[TRANSFER_PENDING] 请在受信任、空闲且无排队消息的会话中处理未完成的交接；来源保持冻结。'],
    ])
    if (blocked) {
      ctx.ui.notify(blocked, 'warning')
      return
    }
    const current = state.workflowState
    if (!current || current.workflowId !== intent.workflowId || current.sessionId !== ctx.sessionManager.getSessionId()) {
      ctx.ui.notify('[TRANSFER_PENDING] 当前工作流与交接记录不匹配；来源保持冻结。', 'warning')
      return
    }
    const sourceFile = ctx.sessionManager.getSessionFile?.()
    if (!sourceFile) {
      ctx.ui.notify('[TRANSFER_PENDING] 当前session未持久化，无法核对交接目标；来源保持冻结。', 'warning')
      return
    }
    const key = transferKey(sourceFile, intent.sourceSessionId, intent.id)
    const generation = state.roleContextGeneration
    const intentHash = handoffHash(intent)
    const sourceUnchanged = () => {
      const latest = latestOutgoing(ctx, current)
      return state.roleContextGeneration === generation && state.workflowState === current
        && latest?.type === 'custom' && latest.id === entryId && handoffHash(latest.data) === intentHash
        && !state.runtimeDisposed && ctx.isProjectTrusted() && ctx.isIdle() && !ctx.hasPendingMessages()
        && !state.agentRunActive && ctx.sessionManager.getSessionId() === current.sessionId
    }
    const appendCancelled = () => pi.appendEntry(SESSION_HANDOFF_ENTRY, { ...intent, phase: 'cancelled' })
    const preflightStep = await runTransferAbandonPreflight(ctx, {
      key,
      alreadyCancelledLocally: intent.phase === 'cancelled',
      isUnchanged: sourceUnchanged,
      appendCancelled,
      onRecovered: () => restoreAbandonedWorkflow(ctx, current),
    })
    if (preflightStep === 'done')
      return
    if (!ctx.hasUI) {
      ctx.ui.notify('[TRANSFER_PENDING] 放弃交接需要交互确认；来源保持冻结。', 'warning')
      return
    }
    const message = [
      `交接 ${intent.id} 未在会话目录中找到接收方（已检查 ${dirname(sourceFile)}）。`,
      '确认后：记录本次交接已取消，之后出现的未激活目标会话也无法再激活；工作流回到当前会话，可重新 /devflow fresh，或 /devflow workflow resume 留在这里。',
      '如果你已在另一个会话继续这个工作流，请选择取消。',
    ].join('\n')
    confirming = true
    let confirmed = false
    try {
      confirmed = await ctx.ui.confirm('放弃未完成的会话交接？', message)
    }
    finally {
      confirming = false
    }
    if (!confirmed) {
      ctx.ui.notify('已保留交接冻结；来源未改动。', 'warning')
      return
    }
    const outcome = await cancelTransferUnderLock({ key, isUnchanged: sourceUnchanged, appendCancelled })
    if (!outcome.ok) {
      ctx.ui.notify(outcome.message, outcome.level)
      return
    }
    restoreAbandonedWorkflow(ctx, current)
  }
  function restoreAbandonedWorkflow(ctx: ExtensionContext, current: WorkflowState) {
    const restored = cloneState(current)
    restored.status = 'paused'
    // A boundary with a blocked task can only have been a task-blocked pause before freezing.
    if (restored.tasks.some(task => task.status === 'blocked')) {
      restored.pauseReason = 'task-blocked'
      restored.taskPauseReason = '跨session交接已放弃；原阻塞任务保留，核对后使用 /devflow workflow retry <taskId>。'
    }
    else {
      restored.pauseReason = SESSION_HANDOFF_REVIEW
      restored.taskPauseReason = '跨session交接已放弃；可重新执行 /devflow fresh，或 /devflow workflow resume 留在当前会话。'
    }
    try {
      deps.persist(restored, ctx)
    }
    catch (error) {
      ctx.ui.notify('交接已记录为取消，但工作流状态未保存：' + textOf(error) + '；修复后再次执行 /devflow fresh 完成恢复。', 'error')
      return
    }
    ctx.ui.notify(restored.taskPauseReason, 'info')
  }
  function incomingEvidence(ctx: ExtensionContext, dependencies: string[]) {
    const workflow = state.workflowState
    if (!workflow || !dependencies.length || !ctx.isProjectTrusted() || workflow.sessionId !== ctx.sessionManager.getSessionId())
      return
    const record = incomingTransfer(ctx)
    if (!record || record.workflowId !== workflow.workflowId)
      return
    const { packet } = sourceManager(record, ctx, readArchiveCached)
    const sources = packet.sources.filter(source => dependencies.includes(source.taskId)
      && workflow.tasks.some(task => task.id === source.taskId && task.status === 'completed'))
    return { record, workflow, sources }
  }
  function dependencyEvidenceIds(ctx: ExtensionContext, taskId: string): string[] {
    try {
      const workflow = state.workflowState
      const current = workflow?.tasks.find(task => task.id === workflow.currentTaskId)
      if (isExecutionBlockedState(state) || workflow?.status !== 'running' || current?.status !== 'in_progress'
        || current.outcomeUnknown || current.role !== state.activeRole?.role || !current.dependsOn.includes(taskId))
        return []
      // Only advertise declared pointers. The actual read still checks the original branch and receipt.
      const source = incomingEvidence(ctx, [taskId])?.sources[0]
      if (!source?.sourceFile || !source.sourceSessionId)
        return []
      return [...new Set(source.evidenceIds)]
        .filter(id => id.length > 0 && id.length <= TASK_MEMORY_LIMITS.evidenceIdLength && !/[\s/\\]/u.test(id))
        .slice(0, TASK_MEMORY_LIMITS.evidencePerRequest)
    }
    catch {
      return []
    }
  }
  function readEvidence(ctx: ExtensionContext, id: string, dependencies: string[]): TaskEvidence | undefined {
    try {
      const incoming = incomingEvidence(ctx, dependencies)
      if (!incoming)
        return
      const { record, workflow, sources } = incoming
      const source = sources.find(source => source.evidenceIds.includes(id))
      if (!source?.sourceFile)
        return
      const archive = readArchiveCached(source.sourceFile, record.projectRoot, source.sourceSessionId)
      if (!archive.ok)
        return
      const manager = archive.value
      if (manager.getSessionId() !== source.sourceSessionId || realpathSync(manager.getCwd()) !== record.projectRoot)
        return
      const branch = manager.getBranch(id)
      const anchor = branch.findLast(entry => entry.type === 'custom_message' && entry.customType === WORKFLOW_TASK_MESSAGE_TYPE)
      const parsed = parseTaskMemoryIdentity(anchor?.type === 'custom_message' ? anchor.details : undefined)
      if (!parsed.ok)
        return
      const identity = parsed.value
      if (identity.workflowId !== record.workflowId || identity.sessionId !== source.sourceSessionId
        || identity.taskId !== source.taskId || identity.planVersion > workflow.planVersion)
        return
      const entry = manager.getEntry(id)
      if (!isSuccessfulTaskSource(branch, id, identity) || entry?.type !== 'message' || entry.message.role !== 'toolResult')
        return
      const text = contentText(entry.message.content)
      // Same head-and-tail bound as current-session evidence: failures are usually at the end.
      return { id, text: bounded(text, 4096), truncated: text.length > 4096, sourceTaskId: source.taskId, sourceSessionId: source.sourceSessionId, historical: true }
    }
    catch {
      return
    }
  }
  return { beforeDispatch, fresh, dependencyEvidenceIds, readEvidence, generalHandoff }
}
