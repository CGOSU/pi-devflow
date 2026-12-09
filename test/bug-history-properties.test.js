import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { forAll, forAllAsync, gen } from './support/property-test.js'
import { withTempDirectory } from './support/temp-directory.js'
import {
  appendWorkflowReplanDirection,
  applyWorkflowReplan,
  blockWorkflowTask,
  cancelWorkflow,
  clearWorkflowStopped,
  cloneState,
  completeWorkflowTask,
  createWorkflowState,
  getWorkflowExecutionDuration,
  hydrateWorkflowState,
  markWorkflowStopped,
  markWorkflowTaskStarted,
  recordWorkflowNudge,
  recoverWorkflowState,
  requestWorkflowReplan,
  resetWorkflowNudges,
  retryWorkflowTask,
  sameWorkflowHandoffIdentity,
  setWorkflowHandoffPhase,
  startWorkflowTask,
  validateWorkflowExecutionRoles,
  validateWorkflowHandoffIdentity,
  validateWorkflowPlan,
  workflowHandoffIdentity,
  WORKFLOW_MAX_NUDGES,
} from '../src/workflow.ts'
import { workflowHistoricalTaskIds } from '../src/workflow-replan.ts'
import { assertAcyclic } from '../src/workflow-validation.ts'
import { selectWorkflowScheduleEffect, transitionWorkflowDispatch } from '../src/workflow-orchestrator.ts'
import { hasCurrentWorkflowVerification, parseWorkflowVerification, restoreWorkflowVerification } from '../src/workflow-verification.ts'
import { createWorkflowProgressTracker } from '../src/workflow-progress.ts'
import { isExplicitWorkflowChildInput, isExplicitWorkflowReplanInput, isWorkflowContinuationInput, parseExplicitWorkflowQuestionInput, parseWorkflowControlInput } from '../src/workflow-input-intent.ts'
import { createWorkflowRecoveryDisposition, workflowRecoveryDispositionMatches } from '../src/workflow-recovery-disposition.ts'
import { applyParsedTaskCheckpoint, checkpointTaskMemory, createTaskMemory, recordTaskObservations } from '../src/task-memory.ts'
import { findMatchingRole, normalizeModelReference, resolveWorkflowExecutor } from '../src/roles.ts'
import { AUTO_THINKING_LEVELS, parseAutoModel, validateAutoModelCapabilities, validateAutoSuggestion } from '../src/auto-model.ts'
import { normalizeToolProposals, settleToolPairs } from '../src/handoff-execution-history.ts'
import { generalHandoffBranchHash } from '../src/general-session-handoff.ts'
import { buildSessionHandoff, handoffEnvelope, resolveHandoffSnapshot } from '../src/session-handoff.ts'
import { isDiagnosticSessionKey } from '../src/diagnostic-paths.ts'
import { diffCatalog } from '../src/skill-catalog.ts'
import { createExtensionRuntimeState, matchPolicy } from '../extensions/runtime-state.ts'
import { acquireDispatchLock, releaseDispatchLock, resetDispatchLock } from '../extensions/workflow/dispatch-lock.ts'
import { toolResultFailed } from '../extensions/workflow/task-memory-runtime.ts'
import { createRoleRecovery } from '../extensions/role/role-recovery.ts'
import { branchContainsExactlyOneAnchor, groupToolMessages, hasCompleteToolPairs } from '../extensions/role/role-context-protocol.ts'
import { restoreSystemMessagePositions } from '../extensions/role/context-system-messages.ts'
import { boundContextWindow } from '../extensions/role/role-context-budget.ts'
import { evaluateContextCapacity } from '../extensions/role/role-context-capacity.ts'
import { compactSearch } from '../extensions/session/compaction-search.ts'
import { generalToolSettlement, nestedToolSettlement } from '../extensions/session/general-tool-settlement.ts'
import { parseCacheUsage } from '../extensions/diagnostics/cache-status.ts'
import { durationStats } from '../extensions/diagnostics/runtime-diagnostics-report.ts'
import { classifyEditArguments, classifyEditError, EDIT_GUARD_CODES } from '../extensions/edit-guard.ts'
import { assessCodemodeRepetition } from '../extensions/abnormal-tool-guard.ts'
import { calculateDuration, dateRange, scanSessionFile } from '../scripts/pi-usage/core.js'
import { calculateCacheRatio, formatDateMinute } from '../scripts/pi-usage/report.js'

const PASS_CHECK = [{ check: 'test', status: 'passed', details: 'ok' }]

function makeExecutingWorkflow(sessionId = 's1', now = 1000) {
  let s = createWorkflowState({
    sessionId,
    summary: 'Plan',
    tasks: [
      { id: 't1', task: 'Do 1', files: ['a.ts'], acceptanceCriteria: ['done'] },
      { id: 't2', task: 'Do 2', files: ['b.ts'], acceptanceCriteria: ['done'], dependsOn: ['t1'] },
    ],
  }, now)
  s = startWorkflowTask(s, 't1', now + 10)
  s = setWorkflowHandoffPhase(s, 'dispatching', now + 20)
  s = markWorkflowTaskStarted(s, 't1', now + 30)
  return s
}

// --- Cluster 1: Workflow State, Orchestration, Identity, Policy & Verification ---

test('PBT 1.1: plans containing architect as an execution role are universally rejected', () => {
  const roleArb = gen.oneOf('developer-test', 'docs-commit', 'architect', 'reviewer')
  const planArb = gen.array(roleArb, { minLength: 1, maxLength: 6 })
  forAll(planArb, (roles) => {
    const tasks = roles.map((role, i) => ({
      id: `task-${i}`,
      role,
      task: `Task ${i}`,
      files: [`f${i}.ts`],
      acceptanceCriteria: ['ok'],
      dependsOn: [],
    }))
    const hasArchitect = roles.includes('architect')
    const check = validateWorkflowExecutionRoles(tasks)
    assert.equal(check.ok, !hasArchitect)
    if (hasArchitect)
      assert.throws(() => validateWorkflowPlan({ summary: 'S', tasks }))
    else
      assert.doesNotThrow(() => validateWorkflowPlan({ summary: 'S', tasks }))
  }, { runs: 120 })
})

test('PBT 1.2: single-field identity perturbation always fails handoff validation & anchor count must equal 1', () => {
  const fields = ['sessionId', 'workflowId', 'planVersion', 'recoveryGeneration', 'taskId', 'attemptId', 'handoffId']
  const arb = gen.record({
    field: gen.oneOf(...fields),
    anchorCount: gen.int(0, 4),
    noiseCount: gen.int(0, 5),
  })
  forAll(arb, ({ field, anchorCount, noiseCount }) => {
    const state = makeExecutingWorkflow()
    const id = workflowHandoffIdentity(state)
    assert.equal(sameWorkflowHandoffIdentity(id, { ...id }), true)
    const mutated = { ...id, [field]: typeof id[field] === 'number' ? id[field] + 1 : `${id[field]}-bad` }
    assert.equal(sameWorkflowHandoffIdentity(id, mutated), false)
    const validBranch = [{ type: 'custom_message', customType: 'pi-init-workflow-task', details: id }]
    const res = validateWorkflowHandoffIdentity(state, mutated, { sessionId: 's1', branch: validBranch })
    assert.equal(res.ok, false)

    const branch = []
    for (let i = 0; i < noiseCount; i++)
      branch.push({ type: 'message', id: `n-${i}`, message: { role: 'user', content: 'hi' } })
    for (let i = 0; i < anchorCount; i++)
      branch.push({ type: 'custom_message', customType: 'pi-init-workflow-task', details: id })
    assert.equal(branchContainsExactlyOneAnchor(branch, 'pi-init-workflow-task', id), anchorCount === 1)
  }, { runs: 100 })
})

test('PBT 1.3: cloneState isolates arbitrary nested mutations from the original state', () => {
  const arb = gen.record({
    newSummary: gen.string({ minLength: 1, maxLength: 16 }),
    newFile: gen.string({ minLength: 1, maxLength: 12 }),
    newConstraint: gen.string({ minLength: 1, maxLength: 12 }),
  })
  forAll(arb, ({ newSummary, newFile, newConstraint }) => {
    const original = makeExecutingWorkflow()
    const snap = structuredClone(original)
    const cloned = cloneState(original, 2000)
    cloned.plan.summary = newSummary
    cloned.plan.constraints.push(newConstraint)
    cloned.tasks[0].files.push(newFile)
    cloned.handoff.phase = 'queued'
    assert.deepEqual(original, snap)
  }, { runs: 80 })
})

test('PBT 1.4: hydrateWorkflowState is total on arbitrary JSON and never throws uncaught', () => {
  forAll(gen.json(3), (raw) => {
    const result = hydrateWorkflowState(raw)
    assert.equal(typeof result.ok, 'boolean')
    if (!result.ok) {
      assert.equal(typeof result.code, 'string')
      assert.ok(result.code.length > 0)
    }
  }, { runs: 150 })
})

test('PBT 1.5: dispatch-lock lease exclusivity holds under arbitrary acquire/release/reset interleavings', () => {
  const opArb = gen.array(gen.oneOf('acquire', 'release-current', 'release-stale', 'reset'), { minLength: 1, maxLength: 30 })
  forAll(opArb, (ops) => {
    const state = createExtensionRuntimeState()
    let activeLease
    const staleLeases = []
    for (const op of ops) {
      if (op === 'acquire') {
        if (activeLease)
          staleLeases.push(activeLease)
        activeLease = acquireDispatchLock(state)
      }
      else if (op === 'release-stale' && staleLeases.length > 0) {
        const wasInFlight = state.workflowDispatchInFlight
        const prevLease = state.workflowDispatchLease
        releaseDispatchLock(state, staleLeases[0])
        assert.equal(state.workflowDispatchInFlight, wasInFlight)
        assert.equal(state.workflowDispatchLease, prevLease)
      }
      else if (op === 'release-current' && activeLease) {
        releaseDispatchLock(state, activeLease)
        assert.equal(state.workflowDispatchInFlight, false)
        assert.equal(state.workflowDispatchLease, undefined)
        staleLeases.push(activeLease)
        activeLease = undefined
      }
      else if (op === 'reset') {
        if (activeLease)
          staleLeases.push(activeLease)
        activeLease = undefined
        resetDispatchLock(state)
      }
      assert.equal(state.workflowDispatchInFlight, state.workflowDispatchLease !== undefined)
    }
  }, { runs: 120 })
})

test('PBT 1.6: matchPolicy strictly short-circuits predicates and lazily evaluates only the matched result', () => {
  const arb = gen.record({
    length: gen.int(1, 10),
    matchIndex: gen.int(0, 10),
  })
  forAll(arb, ({ length, matchIndex }) => {
    const target = matchIndex < length ? matchIndex : -1
    const evaluatedPreds = []
    const evaluatedResults = []
    const rules = Array.from({ length }, (_, idx) => [
      () => {
        if (target >= 0 && idx > target)
          throw new Error(`predicate ${idx} evaluated past match ${target}`)
        evaluatedPreds.push(idx)
        return idx === target
      },
      () => {
        if (idx !== target)
          throw new Error(`result ${idx} evaluated when match was ${target}`)
        evaluatedResults.push(idx)
        return `matched-${idx}`
      },
    ])
    const out = matchPolicy(rules)
    if (target >= 0) {
      assert.equal(out, `matched-${target}`)
      assert.deepEqual(evaluatedResults, [target])
      assert.equal(evaluatedPreds.length, target + 1)
    }
    else {
      assert.equal(out, undefined)
      assert.deepEqual(evaluatedResults, [])
      assert.equal(evaluatedPreds.length, length)
    }
  }, { runs: 100 })
})

test('PBT 1.7: parseWorkflowVerification rejects spoofed sourceSessionId/invalid fields and accepts valid checks', () => {
  const statusArb = gen.oneOf('passed', 'failed', 'not-run')
  const arb = gen.record({
    check: gen.slug({ minLength: 1, maxLength: 12 }),
    status: statusArb,
    details: gen.slug({ minLength: 1, maxLength: 16 }),
    spoofSource: gen.bool(),
    extraField: gen.bool(),
  })
  forAll(arb, ({ check, status, details, spoofSource, extraField }) => {
    const item = {
      check: ` ${check} `,
      status,
      details: ` ${details} `,
      ...(spoofSource ? { sourceSessionId: 'old-session' } : {}),
      ...(extraField ? { extra: 1 } : {}),
    }
    const parsed = parseWorkflowVerification([item])
    if (spoofSource || extraField) {
      assert.equal(parsed.ok, false)
    }
    else {
      assert.equal(parsed.ok, true)
      assert.equal(parsed.value[0].check, check)
      assert.equal(parsed.value[0].details, details)
      assert.equal(restoreWorkflowVerification(parsed.value).ok, true)
      assert.equal(hasCurrentWorkflowVerification(parsed.value), status !== 'not-run')
    }
    if (spoofSource && !extraField) {
      const restored = restoreWorkflowVerification([item])
      assert.equal(restored.ok, true)
      assert.equal(hasCurrentWorkflowVerification(restored.value), false)
    }
  }, { runs: 120 })
})

// --- Cluster 2: Replan, Goals, Recovery, Progress & Intent ---

test('PBT 2.1: replan-dispatch-failed rotates handoffId and stays schedulable; cancel discards requested revisions', () => {
  const arb = gen.record({
    direction: gen.slug({ minLength: 2, maxLength: 14 }),
    now: gen.int(5000, 50000),
  })
  forAll(arb, ({ direction, now }) => {
    let s = createWorkflowState({
      sessionId: 's1',
      summary: 'P',
      tasks: [{ id: 't1', task: 'T1', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 1000)
    s = requestWorkflowReplan(s, { revisionId: 'rev-1', direction }, 2000)
    s.continuation.handoffId = 'h-init'
    const req = transitionWorkflowDispatch(s, {
      type: 'replan-dispatch-requested',
      identity: {
        sessionId: s.sessionId,
        workflowId: s.workflowId,
        planVersion: s.planVersion,
        recoveryGeneration: s.recoveryGeneration,
        revisionId: 'rev-1',
        handoffId: 'h-init',
      },
    }, now)
    assert.equal(req.state.continuation.phase, 'dispatching')
    const failed = transitionWorkflowDispatch(req.state, {
      type: 'replan-dispatch-failed',
      identity: {
        sessionId: req.state.sessionId,
        workflowId: req.state.workflowId,
        planVersion: req.state.planVersion,
        recoveryGeneration: req.state.recoveryGeneration,
        revisionId: 'rev-1',
        handoffId: 'h-init',
      },
    }, now + 10)
    assert.equal(failed.state.continuation.phase, 'pending')
    assert.notEqual(failed.state.continuation.handoffId, 'h-init')
    assert.deepEqual(selectWorkflowScheduleEffect(failed.state), { kind: 'replan' })

    const cancelled = cancelWorkflow(failed.state, now + 20)
    assert.equal(cancelled.revisions[0].status, 'discarded')
    assert.equal(cancelled.revisions[0].discardedAt, now + 20)
    assert.equal(cancelled.revisions[0].appliedAt, undefined)
  }, { runs: 80 })
})

test('PBT 2.2: recoverWorkflowState universally fences in-flight handoffs & disposition matching rejects single-field changes', () => {
  const phaseArb = gen.oneOf('dispatching', 'queued', 'executing', 'uncertain')
  forAll(phaseArb, (phase) => {
    const s = startWorkflowTask(createWorkflowState({
      sessionId: 's1',
      summary: 'P',
      tasks: [{ id: 't1', task: 'T1', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 1000), 't1', 1100)
    const inflight = setWorkflowHandoffPhase(s, phase, 1200)
    const rec = recoverWorkflowState(inflight, 's1')
    assert.equal(rec.ok, true)
    assert.equal(rec.value.status, 'paused')
    assert.equal(rec.value.pauseReason, 'handoff-outcome-unknown')
    assert.equal(rec.value.tasks[0].status, 'blocked')
    assert.equal(rec.value.tasks[0].outcomeUnknown, true)
    assert.equal(rec.value.handoff, undefined)
    assert.equal(rec.value.stoppedAt, undefined)
    assert.ok(rec.value.recoveryGeneration > inflight.recoveryGeneration)
  }, { runs: 40 })

  const dispFields = ['sessionId', 'sourceEntryId', 'sourceErrorCode']
  forAll(gen.oneOf(...dispFields), (field) => {
    const base = {
      sessionId: 's1',
      sourceEntryId: 'entry-1',
      sourceErrorCode: 'WORKFLOW_STATE_INVALID',
      confirmedUnknownOutcome: true,
    }
    const created = createWorkflowRecoveryDisposition(base)
    assert.equal(created.ok, true)
    const source = { sessionId: base.sessionId, sourceEntryId: base.sourceEntryId, sourceErrorCode: base.sourceErrorCode }
    const exact = workflowRecoveryDispositionMatches(created.value, source)
    assert.equal(exact.ok, true)
    assert.equal(exact.value, true)
    const perturbed = { ...source, [field]: field === 'sourceErrorCode' ? 'WORKFLOW_HANDOFF_STATE_MISMATCH' : `${source[field]}-other` }
    const mismatch = workflowRecoveryDispositionMatches(created.value, perturbed)
    assert.equal(mismatch.ok, true)
    assert.equal(mismatch.value, false)
  }, { runs: 40 })
})

test('PBT 2.3: assertAcyclic agrees with Kahn topological sort oracle & replan directions preserve order', () => {
  const graphArb = gen.record({
    n: gen.int(1, 7),
    edges: gen.array(gen.tuple(gen.int(0, 6), gen.int(0, 6)), { minLength: 0, maxLength: 14 }),
  })
  function hasCycleOrDangling(n, edges) {
    const adj = Array.from({ length: n }, () => new Set())
    const indeg = Array.from({ length: n }, () => 0)
    for (const [u, v] of edges) {
      if (u >= n || v >= n)
        return true
      if (!adj[v].has(u)) {
        adj[v].add(u)
        indeg[u] += 1
      }
    }
    const queue = []
    for (let i = 0; i < n; i++) {
      if (indeg[i] === 0)
        queue.push(i)
    }
    let visited = 0
    while (queue.length) {
      const node = queue.shift()
      visited += 1
      for (const next of adj[node]) {
        indeg[next] -= 1
        if (indeg[next] === 0)
          queue.push(next)
      }
    }
    return visited !== n
  }
  forAll(graphArb, ({ n, edges }) => {
    const validEdges = edges.filter(([u]) => u < n)
    const tasks = Array.from({ length: n }, (_, i) => ({
      id: `t${i}`,
      dependsOn: [...new Set(validEdges.filter(([u]) => u === i).map(([, v]) => `t${v}`))],
    }))
    const oracleInvalid = hasCycleOrDangling(n, validEdges)
    let threw = false
    try {
      assertAcyclic(tasks)
    }
    catch {
      threw = true
    }
    assert.equal(threw, oracleInvalid)
  }, { runs: 200 })

  const dirsArb = gen.array(gen.slug({ minLength: 2, maxLength: 10 }), { minLength: 2, maxLength: 6 })
  forAll(dirsArb, (dirs) => {
    let s = createWorkflowState({
      sessionId: 's1',
      summary: 'P',
      tasks: [{ id: 't1', task: 'T1', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 1000)
    s = requestWorkflowReplan(s, { revisionId: 'rev-1', direction: dirs[0] }, 2000)
    for (let i = 1; i < dirs.length; i++)
      s = appendWorkflowReplanDirection(s, dirs[i], 2000 + i)
    assert.equal(s.pendingRevision.direction, dirs.join('\n'))
    const historical = workflowHistoricalTaskIds(s)
    assert.ok(historical.has('t1'))
    assert.throws(() => applyWorkflowReplan(s, {
      revisionId: 'rev-1',
      summary: 'New',
      tasks: [{ id: 't1', task: 'Reuse', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, 3000))
  }, { runs: 60 })
})

test('PBT 2.4: workflow-input-intent parsers are total on arbitrary unicode strings', () => {
  forAll(gen.string({ minLength: 0, maxLength: 40 }), (text) => {
    assert.equal(typeof isWorkflowContinuationInput(text), 'boolean')
    assert.equal(typeof isExplicitWorkflowReplanInput(text), 'boolean')
    assert.equal(typeof isExplicitWorkflowChildInput(text), 'boolean')
    parseExplicitWorkflowQuestionInput(text)
    parseWorkflowControlInput(text)
  }, { runs: 150 })
})

test('PBT 2.5: progress tracker never resets on replan-only loops & max nudges never fabricates outcomeUnknown', () => {
  const arb = gen.array(gen.slug({ minLength: 2, maxLength: 12 }), { minLength: 3, maxLength: 8 })
  forAll(arb, (summaries) => {
    const tracker = createWorkflowProgressTracker()
    let s = makeExecutingWorkflow()
    tracker.observe(s)
    for (let i = 0; i < summaries.length; i++) {
      s = cloneState(s, 2000 + i * 10)
      s.plan.summary = summaries[i]
      const obs = tracker.observe(s)
      assert.equal(obs.lastVerifiedProgress, undefined)
    }
  }, { runs: 60 })

  forAll(gen.int(1, 5), (resets) => {
    let s = makeExecutingWorkflow()
    for (let i = 0; i < resets; i++) {
      s = recordWorkflowNudge(s, 2000 + i * 10)
      s = resetWorkflowNudges(s, 2000 + i * 10 + 5)
      assert.equal(s.nudgeCount, 0)
    }
    for (let i = 0; i < WORKFLOW_MAX_NUDGES; i++)
      s = recordWorkflowNudge(s, 3000 + i * 10)
    assert.equal(s.status, 'paused')
    assert.equal(s.pauseReason, 'task-blocked')
    assert.notEqual(s.tasks[0].outcomeUnknown, true)
  }, { runs: 40 })
})

// --- Cluster 3: Task Memory & Tool Failure Classification ---

test('PBT 3.1: toolResultFailed universally detects isError, exitCode, exit_code, and nested failures', () => {
  const arb = gen.record({
    isError: gen.bool(0.25),
    exitCode: gen.oneOf(undefined, 0, 1, 2, 127),
    exit_code: gen.oneOf(undefined, 0, 1, 137),
    nestedStatus: gen.oneOf(undefined, 'ok', 'error', 'aborted'),
  })
  forAll(arb, ({ isError, exitCode, exit_code, nestedStatus }) => {
    const details = {}
    if (exitCode !== undefined)
      details.exitCode = exitCode
    if (exit_code !== undefined)
      details.exit_code = exit_code
    const nestedCalls = nestedStatus !== undefined
      ? { calls: [{ id: '1', toolName: 'bash', isError: nestedStatus !== 'ok', status: nestedStatus }] }
      : undefined
    const msg = { isError, details, nestedCalls }
    const expectedFailure = isError
      || (exitCode !== undefined && exitCode !== 0)
      || (exit_code !== undefined && exit_code !== 0)
      || (nestedStatus !== undefined && nestedStatus !== 'ok')
    assert.equal(toolResultFailed(msg), expectedFailure)
  }, { runs: 150 })
})

test('PBT 3.2: task memory preserves pinned evidence, bounds observations <= 48, and only advances progressRevision on real new facts', () => {
  const obsArb = gen.array(gen.record({
    id: gen.id('obs', 60),
    toolName: gen.oneOf('read', 'grep', 'bash', 'edit'),
    inputHash: gen.id('in', 8),
    outputHash: gen.id('out', 8),
    outcome: gen.oneOf('tool-ok', 'tool-error'),
  }), { minLength: 1, maxLength: 30 })

  forAll(obsArb, (rawObs) => {
    const id = workflowHandoffIdentity(makeExecutingWorkflow())
    let mem = createTaskMemory(id)
    const obs = rawObs.map((o, idx) => ({
      ...o,
      toolCallId: `tc-${idx}`,
      summary: `sum-${idx}`,
      derivation: 3,
    }))
    mem = recordTaskObservations(mem, obs, 'wm-1')
    assert.ok(mem.observations.length <= 48)
    const uniqueIds = new Set(mem.observations.map(o => o.id))
    assert.equal(uniqueIds.size, mem.observations.length)

    const okObs = mem.observations.find(o => o.outcome === 'tool-ok')
    if (okObs) {
      const cp = {
        step: 'Step 1',
        accomplished: [{ summary: 'Verified fact', evidenceIds: [okObs.id] }],
        remaining: ['Finish step 2'],
        blockers: [],
        nextStep: 'Step 2',
      }
      const after1 = checkpointTaskMemory(mem, cp)
      assert.equal(after1.revision, 1)
      assert.equal(after1.progressRevision, 1)
      // Idempotence: applying exact same checkpoint does not bump revision or progressRevision
      const afterSame = applyParsedTaskCheckpoint(after1, after1.checkpoint)
      assert.equal(afterSame.revision, 1)
      assert.equal(afterSame.progressRevision, 1)
      // Rewording with same evidence does NOT advance progressRevision
      const reworded = checkpointTaskMemory(after1, { ...cp, step: 'Step 1 reworded' })
      assert.equal(reworded.revision, 2)
      assert.equal(reworded.progressRevision, 1)
      // Adding 40 more observations never evicts pinned okObs.id and stays <= 48
      const flood = Array.from({ length: 40 }, (_, i) => ({
        id: `flood-${i}`,
        toolCallId: `fc-${i}`,
        toolName: 'bash',
        inputHash: `fi-${i}`,
        outputHash: `fo-${i}`,
        outcome: 'tool-ok',
        summary: 'flood',
        derivation: 3,
      }))
      const afterFlood = recordTaskObservations(reworded, flood, 'wm-2')
      assert.ok(afterFlood.observations.some(o => o.id === okObs.id), 'pinned evidence must survive observation pruning')
      assert.ok(afterFlood.observations.length <= 48)
    }
  }, { runs: 80 })
})

// --- Cluster 4: Roles, Auto-Model & Recovery ---

test('PBT 4.1: new session seeded only with model_change/thinking_level_change never triggers roleRecoveryPending', () => {
  const branchArb = gen.array(gen.oneOf('model_change', 'thinking_level_change'), { minLength: 0, maxLength: 8 })
  const reasonArb = gen.oneOf('startup', 'reload', 'resume', 'fork', 'new')
  forAll(gen.tuple(branchArb, reasonArb), ([types, reason]) => {
    const state = createExtensionRuntimeState()
    const pi = { on() {}, appendEntry() {} }
    const recovery = createRoleRecovery(pi, state, { getActiveRole: () => undefined })
    const branch = types.map((type, i) => ({ type, id: `e-${i}` }))
    recovery.restore({ sessionManager: { getBranch: () => branch } }, reason)
    assert.equal(state.roleRecoveryPending, false)
  }, { runs: 80 })
})

test('PBT 4.2: auto-model thinking suggestions stay strictly inside [min, max] ∩ supportedLevels', () => {
  const levels = [...AUTO_THINKING_LEVELS]
  const arb = gen.record({
    minIdx: gen.int(0, levels.length - 1),
    maxIdx: gen.int(0, levels.length - 1),
    initIdx: gen.int(0, levels.length - 1),
    suggestIdx: gen.int(0, levels.length - 1),
    supportedMask: gen.array(gen.bool(), { minLength: levels.length, maxLength: levels.length }),
  })
  forAll(arb, ({ minIdx, maxIdx, initIdx, suggestIdx, supportedMask }) => {
    const lo = Math.min(minIdx, maxIdx)
    const hi = Math.max(minIdx, maxIdx)
    const init = Math.max(lo, Math.min(hi, initIdx))
    const parsed = parseAutoModel({
      provider: 'openai',
      model: 'gpt-5',
      minThinkingLevel: levels[lo],
      initialThinkingLevel: levels[init],
      maxThinkingLevel: levels[hi],
    })
    assert.equal(parsed.ok, true)
    const supported = levels.filter((_, i) => supportedMask[i])
    const caps = validateAutoModelCapabilities(parsed.value, supported)
    const boundsSupported = supported.includes(levels[lo]) && supported.includes(levels[init]) && supported.includes(levels[hi])
    assert.equal(caps.ok, boundsSupported)

    const candidate = levels[suggestIdx]
    const suggestion = validateAutoSuggestion(parsed.value, supported, candidate)
    const expectedOk = supported.includes(candidate) && suggestIdx >= lo && suggestIdx <= hi
    assert.equal(suggestion.ok, expectedOk)
  }, { runs: 150 })
})

test('PBT 4.3: findMatchingRole requires unique match; workflowExecutor fails closed; normalizeModelReference is strict', () => {
  const ref = { provider: 'p1', id: 'm1' }
  const roleCountArb = gen.record({
    matches: gen.int(0, 3),
    others: gen.int(0, 3),
  })
  forAll(roleCountArb, ({ matches, others }) => {
    const roleModels = {}
    for (let i = 0; i < matches; i++)
      roleModels[`match-${i}`] = { provider: 'p1', model: 'm1', thinkingLevel: 'high' }
    for (let i = 0; i < others; i++)
      roleModels[`other-${i}`] = { provider: 'p2', model: `m-${i}`, thinkingLevel: 'low' }
    const found = findMatchingRole({ roleModels }, ref, 'high')
    assert.equal(found, matches === 1 ? 'match-0' : undefined)
  }, { runs: 80 })

  forAll(gen.string({ minLength: 1, maxLength: 16 }).filter(s => s.trim() !== 'local'), (badExec) => {
    assert.equal(resolveWorkflowExecutor({ workflowExecutor: badExec }).ok, false)
  }, { runs: 80 })

  forAll(gen.tuple(gen.slug({ minLength: 1, maxLength: 8 }), gen.slug({ minLength: 1, maxLength: 8 })), ([p, m]) => {
    assert.equal(normalizeModelReference(`${p}/${m}`).ok, true)
    assert.equal(normalizeModelReference(m).ok, false)
    assert.equal(normalizeModelReference(`/${m}`).ok, false)
    assert.equal(normalizeModelReference(`${p}/`).ok, false)
  }, { runs: 80 })
})

// --- Cluster 5: Context Protocol, System Preservation, Budget & Capacity ---

test('PBT 5.1: groupToolMessages partitions valid histories with compactionSummary and rejects orphans', () => {
  const itemArb = gen.oneOf('user', 'custom', 'compactionSummary', 'toolPair', 'plainAssistant')
  forAll(gen.array(itemArb, { minLength: 1, maxLength: 15 }), (kinds) => {
    const messages = []
    let callSeq = 0
    for (const kind of kinds) {
      if (kind === 'user')
        messages.push({ role: 'user', content: 'u', timestamp: 1 })
      else if (kind === 'custom')
        messages.push({ role: 'custom', customType: 'note', content: 'c', timestamp: 1 })
      else if (kind === 'compactionSummary')
        messages.push({ role: 'compactionSummary', summary: 's', tokensBefore: 100, timestamp: 1 })
      else if (kind === 'plainAssistant')
        messages.push({ role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: 1 })
      else {
        const id = `call-${callSeq++}`
        messages.push({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: {} }], timestamp: 1 })
        messages.push({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 1 })
      }
    }
    const groups = groupToolMessages(messages)
    assert.ok(groups !== undefined)
    assert.equal(hasCompleteToolPairs(messages), true)
    const covered = groups.flatMap(g => g.indices).sort((a, b) => a - b)
    assert.deepEqual(covered, messages.map((_, i) => i))

    // Injecting an orphan toolResult must fail closed
    const broken = [...messages, { role: 'toolResult', toolCallId: 'orphan-id', toolName: 'read', content: [], isError: false, timestamp: 1 }]
    assert.equal(groupToolMessages(broken), undefined)
  }, { runs: 120 })
})

test('PBT 5.2 & 5.3: restoreSystemMessagePositions preserves exact system & projected order; boundContextWindow(null) is a no-op', () => {
  const seqArb = gen.array(gen.oneOf('system', 'user', 'assistant'), { minLength: 1, maxLength: 16 })
  forAll(seqArb, (roles) => {
    const original = roles.map((role, i) => ({ role, content: role === 'assistant' ? [{ type: 'text', text: `m${i}` }] : `m${i}`, id: i }))
    const nonSys = original.filter(m => m.role !== 'system')
    // Take every second non-system message as projection
    const projected = nonSys.filter((_, idx) => idx % 2 === 0)
    const restored = restoreSystemMessagePositions(original, projected)
    assert.deepEqual(restored.filter(m => m.role === 'system'), original.filter(m => m.role === 'system'))
    assert.deepEqual(restored.filter(m => m.role !== 'system'), projected)

    const unbounded = boundContextWindow(nonSys, null)
    assert.equal(unbounded.checkpointed, false)
    assert.equal(unbounded.overBudget, false)
    assert.deepEqual(unbounded.messages, nonSys)
  }, { runs: 120 })
})

test('PBT 5.5: evaluateContextCapacity is monotonic & NaN-safe; compactSearch never compacts non-source content', () => {
  const capArb = gen.record({
    window: gen.int(1000, 200000),
    p1: gen.int(0, 120),
    p2: gen.int(0, 120),
  })
  forAll(capArb, ({ window, p1, p2 }) => {
    const lo = Math.min(p1, p2)
    const hi = Math.max(p1, p2)
    const eLo = evaluateContextCapacity({ percent: lo, contextWindow: window }, { provider: 'p', id: 'm', contextWindow: window })
    const eHi = evaluateContextCapacity({ percent: hi, contextWindow: window }, { provider: 'p', id: 'm', contextWindow: window })
    assert.ok(Number.isFinite(eLo.percent) && Number.isFinite(eHi.percent))
    assert.ok(eLo.percent <= eHi.percent)
    if (eLo.status === 'soft-pressure')
      assert.ok(eHi.status === 'soft-pressure' || eHi.status === 'estimated-overflow')
  }, { runs: 100 })

  forAll(gen.weirdNumber(), (bad) => {
    const res = evaluateContextCapacity({ tokens: bad, percent: bad, contextWindow: bad }, { provider: 'p', id: 'm', contextWindow: bad })
    assert.ok(res.percent === null || Number.isFinite(res.percent))
  }, { runs: 60 })

  forAll(gen.string({ minLength: 10, maxLength: 120 }), (text) => {
    assert.equal(compactSearch('grep', text, () => false), undefined)
  }, { runs: 60 })
})

// --- Cluster 6: Session Handoff, Settlement & Branch Hash ---

test('PBT 6.2: generalToolSettlement accepts system + paired isError + unexecuted error/aborted proposals, and rejects contradictions or missing results', () => {
  const arb = gen.record({
    includeSystem: gen.bool(),
    pairIsError: gen.bool(),
    failedStop: gen.oneOf('error', 'aborted'),
    contradictExecuted: gen.bool(),
  })
  forAll(arb, ({ includeSystem, pairIsError, failedStop, contradictExecuted }) => {
    const messages = []
    if (includeSystem)
      messages.push({ role: 'system', content: 'sys' })
    messages.push(
      { role: 'user', content: 'do work' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'res' }], isError: pairIsError },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c-unexec', name: 'edit', arguments: {} }], stopReason: failedStop },
    )
    const executed = contradictExecuted ? new Set(['c-unexec']) : new Set()
    const normalized = normalizeToolProposals(messages, executed)
    assert.equal(normalized.ok, !contradictExecuted)
    const settled = generalToolSettlement(messages, undefined, executed)
    assert.equal(settled.ok, !contradictExecuted)
    if (!contradictExecuted)
      assert.equal(settleToolPairs(normalized.value.messages).ok, true)

    // Unfinished nested call must always fail closed
    assert.equal(nestedToolSettlement({ complete: false, calls: [{ id: 'root/1', toolName: 'read', finished: false }] }, 'root').ok, false)
  }, { runs: 100 })
})

test('PBT 6.3: generalHandoffBranchHash is invariant under allowlisted telemetry and sensitive to any unknown entry', () => {
  const telemetryTypes = ['pi-token-speed', 'pi-init-session-work-time', 'pi-init-run-timing']
  const arb = gen.record({
    telemetry: gen.array(gen.oneOf(...telemetryTypes), { minLength: 1, maxLength: 6 }),
    unknownType: gen.slug({ minLength: 3, maxLength: 12 }).filter(t => !telemetryTypes.includes(t) && t !== 'pi-init-general-handoff'),
  })
  forAll(arb, ({ telemetry, unknownType }) => {
    const base = [
      { type: 'message', id: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'custom', id: 'h1', customType: 'pi-init-general-handoff', data: { source: { toolCallId: 'tc-save' } } },
    ]
    const baseHash = generalHandoffBranchHash(base, 'tc-save')
    const withTelemetry = [
      ...base,
      ...telemetry.map((customType, i) => ({ type: 'custom', id: `tel-${i}`, customType, data: { v: i } })),
    ]
    assert.equal(generalHandoffBranchHash(withTelemetry, 'tc-save'), baseHash)
    const withUnknown = [...withTelemetry, { type: 'custom', id: 'unk-1', customType: unknownType, data: {} }]
    assert.notEqual(generalHandoffBranchHash(withUnknown, 'tc-save'), baseHash)
  }, { runs: 100 })
})

test('PBT 6.5: handoffEnvelope + resolveHandoffSnapshot round-trips inline/referenced snapshots and detects tampering', () => {
  const arb = gen.record({
    large: gen.bool(),
    summary: gen.slug({ minLength: 4, maxLength: 20 }),
  })
  forAll(arb, ({ large, summary }) => {
    let wf = createWorkflowState({
      sessionId: 's1',
      summary,
      tasks: [
        { id: 't1', task: 'Done', files: ['a.ts'], acceptanceCriteria: ['ok'] },
        { id: 't2', task: 'Next', files: ['b.ts'], acceptanceCriteria: ['ok'], dependsOn: ['t1'] },
      ],
    }, 1000)
    wf = startWorkflowTask(wf, 't1', 1100)
    wf = setWorkflowHandoffPhase(wf, 'dispatching', 1200)
    wf = markWorkflowTaskStarted(wf, 't1', 1300)
    wf = completeWorkflowTask(wf, { taskId: 't1', completionSummary: 'done', implementationRationale: 'why', verification: PASS_CHECK }, 1400)

    const snapshot = buildSessionHandoff(wf, [], '/tmp/s1.jsonl')
    if (large)
      snapshot.workflow.plan.summary = 'x'.repeat(40 * 1024)
    const env = handoffEnvelope(snapshot, 'snap-1')
    const entries = [{
      type: 'custom',
      id: 'entry-snap-1',
      customType: 'pi-init-session-handoff',
      data: { version: 1, kind: 'snapshot', id: 'snap-1', packet: snapshot },
    }]
    const resolved = resolveHandoffSnapshot(env, entries)
    assert.equal(resolved.workflow.workflowId, wf.workflowId)

    if ('snapshot' in env) {
      const tampered = [{
        ...entries[0],
        data: { ...entries[0].data, packet: { ...snapshot, workflow: { ...snapshot.workflow, plan: { ...snapshot.workflow.plan, summary: `${snapshot.workflow.plan.summary}!` } } } },
      }]
      assert.throws(() => resolveHandoffSnapshot(env, tampered), /hash|字节/)
    }
  }, { runs: 30 })
})

// --- Cluster 7: Timing, Cache Status, Diagnostics & pi-usage ---

test('PBT 7.1: workflow execution duration conserves exact active intervals across arbitrary stop/pause schedules', () => {
  const scheduleArb = gen.array(gen.record({
    dt: gen.int(1, 500),
    op: gen.oneOf('work', 'stop', 'clear-stop', 'pause-retry'),
  }), { minLength: 1, maxLength: 12 })

  forAll(scheduleArb, (steps) => {
    let now = 1000
    let s = createWorkflowState({
      sessionId: 's1',
      summary: 'Timing',
      tasks: [{ id: 't1', task: 'Work', files: ['a.ts'], acceptanceCriteria: ['ok'] }],
    }, now)
    s = startWorkflowTask(s, 't1', now)
    s = setWorkflowHandoffPhase(s, 'dispatching', now)
    s = markWorkflowTaskStarted(s, 't1', now)
    let expectedActive = 0
    let stopped = false

    for (const { dt, op } of steps) {
      now += dt
      if (!stopped)
        expectedActive += dt
      if (op === 'stop') {
        s = markWorkflowStopped(s, now)
        stopped = true
      }
      else if (op === 'clear-stop') {
        s = clearWorkflowStopped(s, now)
        stopped = false
      }
      else if (op === 'pause-retry') {
        s = blockWorkflowTask(s, { taskId: 't1', reason: 'wait' }, now)
        now += 100
        s = retryWorkflowTask(s, 't1', now)
        stopped = false
        s = startWorkflowTask(s, 't1', now)
        s = setWorkflowHandoffPhase(s, 'dispatching', now)
        s = markWorkflowTaskStarted(s, 't1', now)
      }
      assert.equal(getWorkflowExecutionDuration(s, now), expectedActive)
    }
    now += 50
    if (!stopped)
      expectedActive += 50
    s = completeWorkflowTask(s, { taskId: 't1', completionSummary: 'done', implementationRationale: 'ok', verification: PASS_CHECK }, now)
    assert.equal(getWorkflowExecutionDuration(s), expectedActive)
  }, { runs: 100 })
})

test('PBT 7.2 & 7.4: parseCacheUsage never claims explicit hit/miss on 0/0; diagnostic session keys & durationStats invariants', () => {
  forAll(gen.record({ input: gen.nat(10000), output: gen.nat(10000) }), ({ input, output }) => {
    const parsed = parseCacheUsage({ input, output, cacheRead: 0, cacheWrite: 0 })
    assert.equal(parsed.ok, true)
    assert.equal(parsed.value.kind, 'zero-unconfirmed')
    assert.equal(parseCacheUsage({ input, output, cacheRead: -1, cacheWrite: 0 }).ok, false)
    assert.equal(parseCacheUsage({ input, output, cacheRead: Number.NaN, cacheWrite: 0 }).ok, false)
  }, { runs: 80 })

  forAll(gen.string({ minLength: 0, maxLength: 70 }), (key) => {
    assert.equal(isDiagnosticSessionKey(key), /^[a-f0-9]{64}$/.test(key))
  }, { runs: 100 })

  forAll(gen.array(gen.int(0, 100000), { minLength: 1, maxLength: 40 }), (values) => {
    const stats = durationStats(values)
    const min = Math.min(...values)
    const max = Math.max(...values)
    assert.equal(stats.count, values.length)
    assert.ok(min <= stats.p50 && stats.p50 <= stats.p95 && stats.p95 <= max)
  }, { runs: 120 })
})

test('PBT 7.5: pi-usage streaming EOF checkpoint split equivalence & ratio/duration bounds', async () => {
  const lines = [
    JSON.stringify({ type: 'session', id: 's1', cwd: '/tmp/app', timestamp: '2026-12-01T10:00:00.000Z' }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      timestamp: '2026-12-01T10:01:00.000Z',
      message: { role: 'assistant', provider: 'openai', model: 'gpt-5', usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: { total: 0.01, totalFromProvider: true } } },
    }),
    JSON.stringify({
      type: 'custom',
      id: 'sp1',
      customType: 'pi-token-speed',
      timestamp: '2026-12-01T10:01:05.000Z',
      data: { version: 1, provider: 'openai', model: 'gpt-5', outputTokens: 50, elapsedMs: 1000 },
    }),
  ]
  const fullContent = `${lines.join('\n')}\n`

  await withTempDirectory(async (dir) => {
    const fullFile = join(dir, 'full.jsonl')
    await writeFile(fullFile, fullContent)
    const expected = await scanSessionFile(fullFile)

    await forAllAsync(gen.int(1, fullContent.length - 1), async (split) => {
      const partFile = join(dir, `part-${split}.jsonl`)
      await writeFile(partFile, fullContent.slice(0, split))
      const first = await scanSessionFile(partFile)
      await writeFile(partFile, fullContent)
      const second = await scanSessionFile(partFile, {
        startOffset: first.checkpoint.importedOffset,
        nextLineNumber: first.checkpoint.nextLineNumber,
        cwd: first.checkpoint.cwd,
      })
      assert.equal(first.events.length + second.events.length, expected.events.length)
      assert.equal(first.activityEvents.length + second.activityEvents.length, expected.activityEvents.length)
      assert.equal(first.speedEvents.length + second.speedEvents.length, expected.speedEvents.length)
    }, { runs: 25 })
  })

  forAll(gen.record({ input: gen.nat(50000), cacheRead: gen.nat(50000), cacheWrite: gen.nat(50000) }), ({ input, cacheRead, cacheWrite }) => {
    const { ratio } = calculateCacheRatio({ tokens: input + cacheRead + cacheWrite, cacheRead, cacheWrite })
    assert.ok(Number.isFinite(ratio) && ratio >= 0 && ratio <= 1)
  }, { runs: 100 })

  forAll(gen.weirdNumber(), (bad) => {
    const formatted = formatDateMinute(new Date(bad))
    assert.equal(typeof formatted, 'string')
    assert.ok(!formatted.includes('NaN'))
  }, { runs: 50 })

  const dur = calculateDuration([
    { sourceFile: 'a.jsonl', eventDate: '2026-12-01', eventTimestamp: '2026-12-01T10:00:00.000Z', eventType: 'user', model: '' },
    { sourceFile: 'a.jsonl', eventDate: '2026-12-01', eventTimestamp: '2026-12-01T10:00:30.000Z', eventType: 'assistant', model: 'p/m' },
  ], dateRange('2026-12-01'))
  assert.ok(dur.activeSeconds >= 0 && dur.sessionSpanSeconds >= 0 && dur.modelWaitTotalSeconds >= 0)
})

// --- Cluster 8: Guards & Skill Catalog ---

test('PBT 8.2: edit-guard classifiers are total with valid codes & abnormal-tool-guard detects empty text() loops', () => {
  const validCodes = new Set(Object.values(EDIT_GUARD_CODES))
  forAll(gen.json(2), (raw) => {
    const argRes = classifyEditArguments(raw)
    if (argRes.kind === 'block')
      assert.ok(validCodes.has(argRes.code))
    const errRes = classifyEditError(raw)
    if (errRes.kind === 'classified')
      assert.ok(validCodes.has(errRes.code))
  }, { runs: 120 })

  forAll(gen.int(256, 320), (count) => {
    const repeated = Array.from({ length: count }, () => 'text("")').join('\n')
    assert.equal(assessCodemodeRepetition(repeated).ok, false)
    const unique = Array.from({ length: count }, (_, i) => `const v${i} = ${i}`).join('\n')
    assert.equal(assessCodemodeRepetition(unique).ok, true)
  }, { runs: 25 })
})

test('PBT 8.4: diffCatalog(A, A) is empty and diffCatalog(A, B) is permutation-invariant', () => {
  const resourceArb = gen.record({
    id: gen.id('res', 12),
    kind: gen.oneOf('skill', 'extension'),
    name: gen.slug({ minLength: 2, maxLength: 8 }),
    source: gen.slug({ minLength: 2, maxLength: 8 }),
    languages: gen.constant(['typescript']),
    description: gen.slug({ minLength: 2, maxLength: 10 }),
  })
  const pairArb = gen.tuple(
    gen.uniqueArray(resourceArb, { minLength: 0, maxLength: 8, key: r => r.id }),
    gen.uniqueArray(resourceArb, { minLength: 0, maxLength: 8, key: r => r.id }),
  )
  forAll(pairArb, ([a, b]) => {
    const selfDiff = diffCatalog(a, a)
    assert.equal(selfDiff.added.length, 0)
    assert.equal(selfDiff.removed.length, 0)
    assert.equal(selfDiff.changed.length, 0)

    const d1 = diffCatalog(a, b)
    const d2 = diffCatalog([...a].reverse(), [...b].reverse())
    const ids = list => list.map(x => x.id).sort()
    assert.deepEqual(ids(d1.added), ids(d2.added))
    assert.deepEqual(ids(d1.removed), ids(d2.removed))
    assert.deepEqual(d1.changed.map(x => x.after.id).sort(), d2.changed.map(x => x.after.id).sort())
  }, { runs: 100 })
})
