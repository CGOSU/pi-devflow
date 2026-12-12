import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkStateMachine } from './support/property-test.js'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'
import {
  applyWorkflowReplan,
  appendWorkflowReplanDirection,
  blockWorkflowTask,
  cancelWorkflow,
  clearWorkflowStopped,
  cloneState,
  completeWorkflowTask,
  createWorkflowGoalState,
  createWorkflowState,
  getNextWorkflowTask,
  getWorkflowExecutionDuration,
  hydrateWorkflowState,
  markWorkflowStopped,
  markWorkflowTaskOutcomeUnknown,
  markWorkflowTaskStarted,
  recordWorkflowNudge,
  recoverWorkflowState,
  requestWorkflowGoal,
  requestWorkflowReplan,
  resetWorkflowNudges,
  resumeWorkflow,
  retryWorkflowTask,
  setWorkflowHandoffPhase,
  startWorkflowTask,
} from '../src/workflow.ts'
import { selectWorkflowScheduleEffect } from '../src/workflow-orchestrator.ts'
import { resolveRoleConfig, roleLabel } from '../src/roles.ts'
import { importedWorkflow, transferFrozen } from '../src/session-handoff.ts'
import { generalHandoffBranchHash } from '../src/general-session-handoff.ts'
import { completeRunTiming, createRunTiming, getRunTimingDuration } from '../src/run-timing.ts'
import { completeSessionWorkTime, createSessionWorkTime, getSessionWorkTime, startSessionWorkTime } from '../src/session-work-time.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createRoleRuntime } from '../extensions/role/role-runtime.ts'
import { createRepeatedRejectionGuard } from '../extensions/workflow/workflow-status-polling.ts'
import { boundContextWindow } from '../extensions/role/role-context-budget.ts'
import { pausedContextView } from '../extensions/role/role-context-paused.ts'
import { withDiagnosticLock } from '../extensions/diagnostics/diagnostic-storage.ts'

const PASS_CHECK = [{ check: 'unit', status: 'passed', details: 'ok' }]

function simpleWorkflow(tasks = [{ id: 't1', task: 'Do 1', files: ['a.ts'], acceptanceCriteria: ['done'] }], now = 1000) {
  return createWorkflowState({ sessionId: 's1', summary: 'Plan', tasks }, now)
}

function startAndRun(state, taskId, now) {
  let s = startWorkflowTask(state, taskId, now)
  s = setWorkflowHandoffPhase(s, 'dispatching', now)
  s = markWorkflowTaskStarted(s, taskId, now)
  return s
}

test('C1: recoverWorkflowState on compacting replan produces a state that survives hydrateWorkflowState', () => {
  let s = simpleWorkflow()
  s = requestWorkflowReplan(s, { revisionId: 'r1', direction: 'replan' }, 2000)
  s.continuation = { kind: 'replan', revisionId: 'r1', phase: 'compacting', reason: 'replan-requested' }
  const h1 = hydrateWorkflowState(s)
  assert.equal(h1.ok, true)
  const rec = recoverWorkflowState(h1.value, 's1')
  assert.equal(rec.ok, true)
  const h2 = hydrateWorkflowState(JSON.parse(JSON.stringify(rec.value)))
  assert.equal(h2.ok, true, h2.ok ? '' : h2.message)
})

test('C2: v4-v7 state with legacySourceVersion cannot bypass sessionId isolation', () => {
  const s = simpleWorkflow()
  const tampered = { ...s, legacySourceVersion: 3 }
  const h = hydrateWorkflowState(tampered)
  if (h.ok) {
    const rec = recoverWorkflowState(h.value, 'attacker-session')
    assert.equal(rec.ok, false)
    assert.equal(rec.code, 'WORKFLOW_SESSION_MISMATCH')
  }
})

test('C3: recoverWorkflowState never mutates caller input tasks in place', () => {
  const s = startAndRun(simpleWorkflow(), 't1', 1100)
  const snapshot = structuredClone(s)
  const rec = recoverWorkflowState(s, 's1')
  assert.equal(rec.ok, true)
  assert.deepEqual(s, snapshot)
})

test('C4: legacy v1-v3 hydration strips unvalidated handoff/continuation/identity fields', () => {
  const v3 = {
    version: 3,
    status: 'running',
    plan: { summary: 'legacy', constraints: [] },
    tasks: [{ id: 't1', task: 'a', role: 'developer-test', files: ['a.ts'], acceptanceCriteria: ['ok'], dependsOn: [], status: 'pending' }],
    handoff: { bogus: 123 },
    continuation: { bogus: 456 },
  }
  const h = hydrateWorkflowState(v3)
  assert.equal(h.ok, true)
  assert.equal(h.value.handoff, undefined)
  assert.equal(h.value.continuation, undefined)
  const rec = recoverWorkflowState(h.value, 's1')
  assert.equal(rec.ok, true)
})

test('C5: createWorkflowGoalState never leaves a running workflow with no runnable task or unconfirmed outcomeUnknown', () => {
  let s = simpleWorkflow([
    { id: 't1', task: 'a', files: ['a.ts'], acceptanceCriteria: ['ok'] },
    { id: 't2', task: 'b', files: ['b.ts'], acceptanceCriteria: ['ok'], dependsOn: ['t1'] },
  ], 1000)
  s = startAndRun(s, 't1', 1100)
  s = markWorkflowTaskOutcomeUnknown(s, { taskId: 't1', reason: 'crash' }, 1200)
  s = requestWorkflowGoal(s, { direction: 'extra' }, 1300)
  const next = createWorkflowGoalState(s, {
    summary: 'extra',
    constraints: [],
    tasks: [{ id: 'g1', task: 'g', files: ['g.ts'], acceptanceCriteria: ['ok'], dependsOn: ['t1'] }],
    retainTaskIds: ['t2'],
  }, 1400)
  if (next.status === 'running') {
    assert.ok(getNextWorkflowTask(next), 'running goal workflow must have a runnable task')
    assert.equal(next.tasks.some(t => t.outcomeUnknown), false, 'running goal workflow must not bypass outcomeUnknown')
  }
  else {
    assert.equal(next.status, 'paused')
  }
})

test('C6: active transitions clear stale stoppedAt so active execution/replanning time is not erased', () => {
  let s = simpleWorkflow([
    { id: 't1', task: 'a', files: ['a.ts'], acceptanceCriteria: ['ok'] },
    { id: 't2', task: 'b', files: ['b.ts'], acceptanceCriteria: ['ok'], dependsOn: ['t1'] },
  ], 1000)
  s = startAndRun(s, 't1', 1000)
  s = completeWorkflowTask(s, { taskId: 't1', completionSummary: 'd', implementationRationale: 'r', verification: PASS_CHECK }, 2000)
  s = startWorkflowTask(s, 't2', 2000)
  s = markWorkflowStopped(s, 3000)
  s = setWorkflowHandoffPhase(s, 'executing', 3500)
  assert.equal(s.stoppedAt, undefined)
  s = completeWorkflowTask(s, { taskId: 't2', completionSummary: 'd', implementationRationale: 'r', verification: PASS_CHECK }, 8000)
  assert.equal(getWorkflowExecutionDuration(s), 6500)

  let r = startAndRun(simpleWorkflow(undefined, 1000), 't1', 1000)
  r = markWorkflowStopped(r, 2000)
  r = blockWorkflowTask(r, { taskId: 't1', reason: 'err' }, 3000)
  r = requestWorkflowReplan(r, { direction: 'fix' }, 4000)
  assert.equal(r.status, 'replanning')
  assert.equal(r.stoppedAt, undefined)
})

test('C8: roleLabel does not leak Object.prototype properties and mergeRoleConfigData trims keys', () => {
  assert.equal(roleLabel('constructor'), 'constructor')
  assert.equal(roleLabel('toString'), 'toString')
  const merged = resolveRoleConfig(
    { schemaVersion: 3, roleModels: { architect: { provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' } } },
    { roleModels: { ' architect ': { thinkingLevel: 'low' } } },
  )
  assert.equal(merged.ok, true, merged.ok ? '' : merged.message)
  assert.equal(merged.value.roleModels.architect.thinkingLevel, 'low')
})

test('C9: non-finite now does not poison pausedMilliseconds and legacy completed recovery preserves duration', () => {
  let s = startAndRun(simpleWorkflow(undefined, 1000), 't1', 1000)
  s = blockWorkflowTask(s, { taskId: 't1', reason: 'wait' }, 2000)
  const cloned = cloneState(s, Number.NaN)
  assert.equal(Number.isFinite(cloned.pausedMilliseconds), true)
  assert.equal(Number.isFinite(cloned.updatedAt), true)

  const legacyCompleted = {
    version: 3,
    status: 'completed',
    plan: { summary: 'done', constraints: [] },
    tasks: [{ id: 't1', task: 'a', role: 'developer-test', files: ['a.ts'], acceptanceCriteria: ['ok'], dependsOn: [], status: 'completed', startedAt: 1000, completedAt: 2000 }],
    startedAt: 1000,
    completedAt: 2000,
    updatedAt: 2000,
    pausedMilliseconds: 0,
  }
  const h = hydrateWorkflowState(legacyCompleted)
  assert.equal(h.ok, true)
  const rec = recoverWorkflowState(h.value, 's1')
  assert.equal(rec.ok, true)
  assert.equal(getWorkflowExecutionDuration(rec.value), 1000)
})

test('C10c: resumeWorkflow from boundary-compaction with pendingRevision produces a schedulable replanning continuation', () => {
  let s = simpleWorkflow()
  s = requestWorkflowReplan(s, { revisionId: 'r1', direction: 'replan' }, 2000)
  s.status = 'paused'
  s.pauseReason = 'boundary-compaction-interrupted'
  s.continuation = { kind: 'schedule', phase: 'compacting' }
  const resumed = resumeWorkflow(s, 3000)
  assert.equal(resumed.status, 'replanning')
  assert.equal(resumed.continuation?.kind, 'replan')
  assert.deepEqual(selectWorkflowScheduleEffect(resumed), { kind: 'replan' })
})

test('C11: falsy task.delegation is rejected by hydration and cancelWorkflow clears pauseReason/transferFrozen', () => {
  const s = simpleWorkflow()
  s.tasks[0].delegation = null
  const h = hydrateWorkflowState(s)
  assert.equal(h.ok, false)

  const frozen = simpleWorkflow()
  frozen.status = 'paused'
  frozen.pauseReason = 'session-handoff-imported'
  assert.equal(transferFrozen(frozen), true)
  const cancelled = cancelWorkflow(frozen, 2000)
  assert.equal(cancelled.pauseReason, undefined)
  assert.equal(transferFrozen(cancelled), false)
})

test('C12: importedWorkflow trims sessionId before same-session check and generalHandoffBranchHash tolerates malformed assistant content', () => {
  let s = simpleWorkflow(undefined, 1000)
  s = startAndRun(s, 't1', 1100)
  s = blockWorkflowTask(s, { taskId: 't1', reason: 'handoff' }, 1200)
  assert.throws(() => importedWorkflow({ workflow: s }, ' s1 '), /目标必须是新的session/)
  const ok = importedWorkflow({ workflow: s }, ' s2 ')
  assert.equal(ok.sessionId, 's2')
  assert.equal(ok.continuation, undefined)

  const branch = [
    { type: 'message', id: 'm1', message: { role: 'assistant', content: 'not-an-array' } },
  ]
  assert.doesNotThrow(() => generalHandoffBranchHash(branch, 'm1'))
})

test('C14: extreme finite timestamps do not overflow run-timing or session-work-time durations to Infinity', () => {
  const run = createRunTiming('interactive', -1e308)
  const completed = completeRunTiming(run, 1e308)
  const duration = getRunTimingDuration(completed)
  assert.ok(duration === undefined || Number.isFinite(duration))

  let wt = createSessionWorkTime(0)
  wt = startSessionWorkTime(wt, -1e308)
  wt = completeSessionWorkTime(wt, 1e308)
  assert.equal(Number.isFinite(wt.totalMilliseconds), true)
  assert.equal(Number.isFinite(getSessionWorkTime(wt, 1e308)), true)
})

test('R1: stopTimer does not persist a forbidden-role workflow or wipe workflowRestoreError', async () => {
  await withTempDirectory(async (cwd) => {
    const forbidden = createWorkflowState({
      sessionId: 'session-1',
      summary: 'Bad role',
      tasks: [{ id: 't1', role: 'developer-test', task: 'a', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 1000)
    forbidden.tasks[0].role = 'architect'
    const harness = createExtensionHarness(
      [{ type: 'custom', customType: 'pi-init-workflow', data: forbidden }],
      { cwd, trusted: true, sessionId: 'session-1' },
    )
    await emitExtensionEvent(harness, 'session_start')
    const initialEntries = harness.entries.filter(e => e.customType === 'pi-init-workflow').length
    await emitExtensionEvent(harness, 'input', { source: 'interactive', text: '停止工作' })
    const afterEntries = harness.entries.filter(e => e.customType === 'pi-init-workflow').length
    assert.equal(afterEntries, initialEntries, 'stopTimer must not persist workflow while workflowRestoreError is set')
    const workflowTool = harness.tools.find(t => t.name === 'task_workflow')
    const status = await workflowTool.execute('st', { action: 'status' }, undefined, undefined, harness.context)
    assert.match(status.content[0].text, /architect|不可恢复|错误|WORKFLOW_EXECUTION_ROLE_FORBIDDEN/)
  })
})

test('R2: roleRecovery.restore failure in session_start does not leak previous session workflowState', async () => {
  await withTempDirectory(async (cwd) => {
    const wfA = createWorkflowState({
      sessionId: 'session-a',
      summary: 'Session A',
      tasks: [{ id: 't1', task: 'a', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 1000)
    let failAppend = false
    const harness = createExtensionHarness(
      [{ type: 'custom', customType: 'pi-init-workflow', data: wfA }],
      {
        cwd,
        trusted: true,
        sessionId: 'session-a',
        appendEntry() {
          if (failAppend)
            throw new Error('disk full')
        },
      },
    )
    await emitExtensionEvent(harness, 'session_start', { reason: 'startup' })
    harness.context.sessionManager.getSessionId = () => 'session-b'
    harness.context.sessionManager.getBranch = () => [{ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } }]
    failAppend = true
    await emitExtensionEvent(harness, 'session_start', { reason: 'resume' })
    failAppend = false
    const workflowTool = harness.tools.find(t => t.name === 'task_workflow')
    const status = await workflowTool.execute('st2', { action: 'status' }, undefined, undefined, harness.context)
    assert.doesNotMatch(status.content[0].text, /Session A/)
  })
})

test('R3: executeRoleModel rolls back activeRole when acknowledgeRoleRecovery persistence fails', async () => {
  await withTempDirectory(async (cwd) => {
    await mkdir(join(cwd, '.pi'), { recursive: true })
    await writeFile(join(cwd, '.pi', 'role-models.json'), JSON.stringify({
      schemaVersion: 2,
      mode: 'auto',
      roleModels: { 'developer-test': { provider: 'test', model: 'm1', thinkingLevel: 'high' } },
    }))
    const state = createExtensionRuntimeState()
    state.roleRecoveryPending = true
    state.activeRole = undefined
    const model = { provider: 'test', id: 'm1', reasoning: true, thinkingLevelMap: { max: 'max' } }
    const ctx = {
      cwd,
      model,
      isProjectTrusted: () => true,
      modelRegistry: { find: () => model, async getApiKeyAndHeaders() {
        return { ok: true }
      } },
      ui: { notify() {} },
    }
    const pi = {
      on() {},
      getThinkingLevel: () => 'high',
      setThinkingLevel() {},
      async setModel() {
        return true
      },
    }
    const runtime = createRoleRuntime(pi, state, {
      activityStatus: { setRole() {} },
      acknowledgeRoleRecovery() {
        state.roleRecoveryPending = true
        state.roleRecoveryPersistenceFailed = true
        throw Object.assign(new Error('persist failed'), { code: 'ROLE_RECOVERY_PERSIST_FAILED' })
      },
    })
    await assert.rejects(() => runtime.automaticRole('developer-test', ctx), err => err.code === 'ROLE_RECOVERY_PERSIST_FAILED')
    assert.equal(state.activeRole, undefined, 'activeRole must not remain mutated when recovery acknowledgement fails to persist')
  })
})

test('R4: createRepeatedRejectionGuard stops repeated blocked calls in paused and replanning workflows', () => {
  const state = createExtensionRuntimeState()
  let wf = startAndRun(simpleWorkflow(), 't1', 1000)
  wf = blockWorkflowTask(wf, { taskId: 't1', reason: 'blocked' }, 2000)
  state.workflowState = wf
  const ctx = { sessionManager: { getSessionId: () => 's1', getLeafId: () => 'leaf-1' } }
  const guard = createRepeatedRejectionGuard({ on() {} }, state)
  assert.equal(guard.observe({ toolName: 'bash', toolCallId: 'c1', role: 'developer-test', code: 'WORKFLOW_PAUSED' }, ctx).stop, false)
  assert.equal(guard.observe({ toolName: 'bash', toolCallId: 'c2', role: 'developer-test', code: 'WORKFLOW_PAUSED' }, ctx).stop, false)
  assert.equal(guard.observe({ toolName: 'bash', toolCallId: 'c3', role: 'developer-test', code: 'WORKFLOW_PAUSED' }, ctx).stop, true)
})

test('R6: boundContextWindow handles non-array toolResult.content without throwing TypeError', () => {
  const big = 'x'.repeat(4000)
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: big, isError: false },
    { role: 'user', content: 'next' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: big }], isError: false },
  ]
  assert.doesNotThrow(() => boundContextWindow(messages, 5000))
})

test('R7: pausedContextView fail-closed path strictly retains only user and system messages', () => {
  const wf = blockWorkflowTask(startAndRun(simpleWorkflow(), 't1', 1000), { taskId: 't1', reason: 'err' }, 2000)
  const runtimeState = createExtensionRuntimeState()
  runtimeState.workflowState = wf
  const userMsg = { role: 'user', content: 'recover' }
  const sysMsg = { role: 'system', content: 'host prompt' }
  const messages = [
    userMsg,
    sysMsg,
    { role: 'compactionSummary', content: 'summary' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'orphan', name: 'read', arguments: {} }] },
  ]
  const ctx = {
    sessionManager: {
      getSessionId: () => 's1',
      getBranch: () => [{ id: 'w1', type: 'custom', customType: 'pi-init-workflow', data: wf }],
    },
  }
  const result = pausedContextView(runtimeState, messages, ctx)
  assert.ok(result.messages.includes(userMsg))
  assert.ok(result.messages.includes(sysMsg))
  assert.ok(!result.messages.some(m => m.role === 'assistant'))
})

test('R9: withDiagnosticLock preserves primary error even if rmdir fails during unlock', async () => {
  const primary = new Error('primary action failure')
  const io = {
    async mkdir() {},
    async rmdir() {
      throw new Error('EBUSY unlock failure')
    },
  }
  await assert.rejects(
    () => withDiagnosticLock('/tmp/fake-lock', async () => {
      throw primary
    }, io),
    err => err === primary,
  )
})

test('R12: saveRoleConfig preserves staged overrides added while async write is in flight', async () => {
  await withTempDirectory(async (cwd) => {
    const state = createExtensionRuntimeState()
    const ctx = { cwd, isProjectTrusted: () => true, ui: { notify() {} } }
    const runtime = createRoleRuntime({ on() {}, getThinkingLevel: () => 'high', setThinkingLevel() {}, async setModel() {
      return true
    } }, state, {
      activityStatus: { setRole() {} },
    })
    runtime.stageRoleConfig({ mode: 'auto' })
    const savePromise = runtime.saveRoleConfig(ctx)
    runtime.stageRoleConfig({ workflowMode: 'on' })
    await savePromise
    assert.equal(state.sessionRoleConfigOverrides.workflowMode, 'on', 'concurrent staged update must not be wiped')
  })
})

test('Model Check: Formal Workflow State Machine Invariants hold across random transition sequences', () => {
  function assertWorkflowInvariants(state) {
    // SR-1: Hydration round-trip
    const hydrated = hydrateWorkflowState(JSON.parse(JSON.stringify(state)))
    assert.equal(hydrated.ok, true, hydrated.ok ? '' : `Hydration failed: ${hydrated.code} ${hydrated.message}`)
    // SM-5 & SM-6: Single in_progress iff currentTaskId & handoff
    const inProgress = state.tasks.filter(t => t.status === 'in_progress')
    assert.equal(Boolean(state.currentTaskId), Boolean(state.handoff), 'currentTaskId <-> handoff')
    assert.equal(inProgress.length, state.currentTaskId ? 1 : 0, 'in_progress count === currentTaskId?1:0')
    if (state.currentTaskId)
      assert.equal(inProgress[0].id, state.currentTaskId)
    // SM-2: completed iff all tasks completed
    if (state.status === 'completed') {
      assert.ok(state.tasks.every(t => t.status === 'completed'))
      assert.equal(state.currentTaskId, undefined)
      assert.equal(state.handoff, undefined)
      assert.equal(state.pendingRevision, undefined)
      assert.equal(state.stoppedAt, undefined)
    }
    // SM-3: paused/cancelled/replanning has no active task or handoff
    if (state.status === 'paused' || state.status === 'cancelled' || state.status === 'replanning') {
      assert.equal(state.currentTaskId, undefined)
      assert.equal(state.handoff, undefined)
      assert.equal(inProgress.length, 0)
    }
    // SM-1: running without currentTaskId must have a runnable task
    if (state.status === 'running' && !state.currentTaskId) {
      assert.ok(getNextWorkflowTask(state), 'running state without currentTaskId must have a runnable task')
    }
    // SM-7: outcomeUnknown -> blocked
    for (const task of state.tasks) {
      if (task.outcomeUnknown)
        assert.equal(task.status, 'blocked')
    }
    // TM-1 & TM-3: pausedMilliseconds is finite non-negative & duration is non-negative when defined
    assert.ok(Number.isFinite(state.pausedMilliseconds) && state.pausedMilliseconds >= 0)
    const duration = getWorkflowExecutionDuration(state, state.updatedAt)
    if (duration !== undefined) {
      assert.ok(Number.isFinite(duration) && duration >= 0)
    }
  }

  let clock = 1000
  let seq = 0
  checkStateMachine({
    runs: 60,
    maxSteps: 20,
    seed: 20261208,
    initial(rng) {
      clock = 1000
      seq = 0
      const count = rng.int(1, 4)
      const tasks = []
      for (let i = 0; i < count; i++) {
        const deps = i > 0 && rng.bool(0.5) ? [tasks[rng.int(0, i - 1)].id] : []
        tasks.push({ id: `t${i + 1}`, task: `Task ${i + 1}`, files: [`f${i + 1}.ts`], acceptanceCriteria: ['ok'], dependsOn: deps })
      }
      return createWorkflowState({ sessionId: 'mc-session', summary: 'MC Plan', tasks, reviewRequired: rng.bool(0.25) }, clock)
    },
    chooseStep(rng, state) {
      const actions = []
      if (state.status === 'running' && !state.currentTaskId && getNextWorkflowTask(state))
        actions.push('start')
      if (state.status === 'running' && state.currentTaskId && state.handoff?.phase === 'prepared')
        actions.push('dispatch')
      if (state.status === 'running' && state.currentTaskId && state.handoff?.phase === 'dispatching')
        actions.push('queue', 'mark-started')
      if (state.status === 'running' && state.currentTaskId && state.handoff?.phase === 'queued')
        actions.push('mark-started')
      if (state.status === 'running' && state.currentTaskId && state.handoff?.phase === 'executing')
        actions.push('complete', 'block', 'unknown', 'nudge', 'reset-nudge')
      if (state.status === 'paused' && state.tasks.some(t => t.status === 'blocked'))
        actions.push('retry')
      if (state.status === 'paused' && state.pauseReason === 'architecture-review')
        actions.push('resume')
      if ((state.status === 'running' || (state.status === 'paused' && ['task-blocked', 'handoff-outcome-unknown', 'architecture-review', 'dependency-blocked'].includes(state.pauseReason ?? ''))) && !state.pendingRevision) {
        actions.push('req-replan')
        if (state.pauseReason !== 'architecture-review')
          actions.push('req-goal')
      }
      if (state.pendingRevision)
        actions.push('append-dir')
      if (state.status === 'replanning' && state.pendingRevision?.kind !== 'goal')
        actions.push('apply-replan')
      if (state.status === 'replanning' && state.pendingRevision?.kind === 'goal')
        actions.push('apply-goal')
      if (['running', 'replanning'].includes(state.status) && state.stoppedAt === undefined)
        actions.push('stop')
      if (state.stoppedAt !== undefined)
        actions.push('clear-stop')
      if (state.status !== 'completed' && state.status !== 'cancelled')
        actions.push('recover', 'cancel')
      if (!actions.length)
        return undefined
      return { action: rng.pick(actions), dt: rng.int(1, 500) }
    },
    applyStep(state, step) {
      clock += step.dt
      seq += 1
      switch (step.action) {
        case 'start':
          return startWorkflowTask(state, undefined, clock)
        case 'dispatch':
          return setWorkflowHandoffPhase(state, 'dispatching', clock)
        case 'queue':
          return setWorkflowHandoffPhase(state, 'queued', clock)
        case 'mark-started':
          return markWorkflowTaskStarted(state, state.currentTaskId, clock)
        case 'complete':
          return completeWorkflowTask(state, { taskId: state.currentTaskId, completionSummary: 'done', implementationRationale: 'why', verification: PASS_CHECK }, clock)
        case 'block':
          return blockWorkflowTask(state, { taskId: state.currentTaskId, reason: 'blocked' }, clock)
        case 'unknown':
          return markWorkflowTaskOutcomeUnknown(state, { taskId: state.currentTaskId, reason: 'unknown' }, clock)
        case 'nudge':
          return recordWorkflowNudge(state, clock)
        case 'reset-nudge':
          return resetWorkflowNudges(state, clock)
        case 'retry': {
          const blocked = state.tasks.find(t => t.status === 'blocked')
          return retryWorkflowTask(state, blocked.id, clock, { confirmUnknownOutcome: true })
        }
        case 'resume':
          return resumeWorkflow(state, clock)
        case 'req-replan':
          return requestWorkflowReplan(state, { revisionId: `rev-${seq}`, direction: `dir-${seq}` }, clock)
        case 'req-goal':
          return requestWorkflowGoal(state, { revisionId: `rev-${seq}`, direction: `goal-${seq}` }, clock)
        case 'append-dir':
          return appendWorkflowReplanDirection(state, `more-${seq}`, clock)
        case 'apply-replan': {
          const hasUnknown = state.tasks.some(t => t.outcomeUnknown)
          return applyWorkflowReplan(state, {
            revisionId: state.pendingRevision.revisionId,
            summary: `Replanned ${seq}`,
            tasks: [{ id: `nt${seq}`, task: `New ${seq}`, files: ['n.ts'], acceptanceCriteria: ['ok'] }],
            ...(hasUnknown ? { confirmUnknownOutcome: true, reason: 'checked' } : {}),
          }, clock)
        }
        case 'apply-goal': {
          const retainTaskIds = state.tasks.filter(t => t.status === 'pending').map(t => t.id)
          return createWorkflowGoalState(state, {
            summary: `Goal ${seq}`,
            constraints: [],
            tasks: [{ id: `gt${seq}`, task: `GoalTask ${seq}`, files: ['g.ts'], acceptanceCriteria: ['ok'] }],
            retainTaskIds,
          }, clock)
        }
        case 'stop':
          return markWorkflowStopped(state, clock)
        case 'clear-stop':
          return clearWorkflowStopped(state, clock)
        case 'recover': {
          const rec = recoverWorkflowState(hydrateWorkflowState(JSON.parse(JSON.stringify(state))).value, 'mc-session')
          assert.equal(rec.ok, true)
          clock = Math.max(clock, rec.value.updatedAt ?? clock)
          return rec.value
        }
        case 'cancel':
          return cancelWorkflow(state, clock)
        default:
          return state
      }
    },
    checkInvariants: assertWorkflowInvariants,
  })
})
