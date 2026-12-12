import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { collectChangeEvidence } from '../extensions/workflow/workflow-change-evidence.ts'
import { normalizeDeliveryRecord } from '../src/workflow-delivery-record.ts'
import { WORKFLOW_TASK_MESSAGE_TYPE } from '../src/workflow-protocol.ts'

function fixture() {
  const session = SessionManager.inMemory()
  const ctx = { sessionManager: session, cwd: process.cwd(), isProjectTrusted: () => true }
  const identity = { sessionId: session.getSessionId(), workflowId: 'wf', taskId: 'task', planVersion: 0, recoveryGeneration: 1, handoffId: 'current', attemptId: 'attempt' }
  const anchor = (overrides = {}) => session.appendCustomMessageEntry(WORKFLOW_TASK_MESSAGE_TYPE, 'task', false, { ...identity, ...overrides })
  const call = (id, name, path) => session.appendMessage(fauxAssistantMessage([{ type: 'toolCall', id, name, arguments: { path, content: 'secret body' } }], { stopReason: 'toolUse' }))
  const result = (id, name, overrides) => session.appendMessage({ role: 'toolResult', toolCallId: id, toolName: name, isError: false, content: [{ type: 'text', text: 'secret output' }], ...overrides })
  function pair(id, name, path, overrides) {
    call(id, name, path)
    return result(id, name, overrides)
  }
  return { session, ctx, identity, anchor, call, result, pair, collect: () => collectChangeEvidence(ctx, identity) }
}

function nested(id, name, path) {
  return { id, name, status: 'ok', arguments: { path, content: 'secret edit' }, durationMs: 2 }
}

test('only the live branch and current attempt contribute paired direct and nested change receipts', () => {
  const f = fixture()
  f.anchor({ attemptId: 'old', handoffId: 'old' })
  f.pair('old', 'edit', 'old.ts')
  const anchor = f.anchor()
  f.pair('off-branch', 'write', 'other.ts')
  f.session.branch(anchor)
  const direct = f.pair('direct', 'write', resolve('src', 'a.ts'))
  f.pair('before', 'edit', './b.ts')
  const calls = [nested('batch/1', 'read', 'private.key'), nested('batch/2', 'edit', 'src/../b.ts'), nested('batch/3', 'write', 'c.ts')]
  const batch = f.pair('batch', 'codemode', undefined, {
    nestedCalls: { complete: true, calls },
    details: { calls: calls.map(({ id, name, status }) => ({ id, name, status, args: 'sensitive' })) },
  })
  f.call('pending', 'task_workflow')
  const changes = [{ path: 'src/a.ts', sourceId: direct }, { path: 'b.ts', sourceId: batch }, { path: 'c.ts', sourceId: batch }]
  assert.deepEqual(f.collect(), { changes, omittedChanges: 0 })
  assert.deepEqual(normalizeDeliveryRecord(f.collect()), { changes })
})

test('untrusted, stale, missing, duplicate or superseded task anchors cannot claim changes', () => {
  const f = fixture()
  f.pair('no-anchor', 'edit', 'before.ts')
  assert.equal(f.collect(), undefined)
  f.anchor()
  f.pair('direct', 'write', 'a.ts')
  for (const key of ['sessionId', 'workflowId', 'attemptId', 'taskId', 'handoffId', 'planVersion', 'recoveryGeneration'])
    assert.equal(collectChangeEvidence(f.ctx, { ...f.identity, [key]: 'other' }), undefined)
  assert.equal(collectChangeEvidence({ ...f.ctx, isProjectTrusted: () => false }, f.identity), undefined)
  assert.equal(collectChangeEvidence({ ...f.ctx, sessionManager: { getSessionId: () => f.identity.sessionId, getBranch() {
    throw new Error('unreadable')
  } } }, f.identity), undefined)
  const leaf = f.session.getLeafId()
  f.anchor()
  assert.equal(f.collect(), undefined)
  f.session.branch(leaf)
  f.anchor({ taskId: 'other', handoffId: 'next' })
  f.pair('other', 'edit', 'other.ts')
  assert.equal(f.collect(), undefined)
})

test('missing or ambiguous owners, shell calls, failures and uncertain batches provide no change evidence', () => {
  const f = fixture()
  f.call('cross', 'edit', 'before.ts')
  f.anchor()
  f.result('cross', 'edit')
  f.result('orphan', 'write')
  f.call('wrong', 'edit', 'a.ts')
  f.result('wrong', 'write')
  f.pair('duplicate', 'write', 'a.ts')
  f.result('duplicate', 'write')
  f.call('ambiguous', 'edit', 'a.ts')
  f.pair('ambiguous', 'edit', 'b.ts')
  f.pair('bash', 'bash', 'a.ts')
  f.pair('error', 'edit', 'a.ts', { isError: true })
  f.pair('unknown', 'write', 'a.ts', { details: { outcomeUnknown: true } })
  f.pair('absent', 'write', 'a.ts', { isError: undefined })
  for (const [id, overrides] of Object.entries({
    incomplete: { complete: false },
    wrongOwner: { calls: [nested('other/1', 'edit', 'b.ts')] },
    failed: { calls: [nested('failed/1', 'edit', 'a.ts'), { ...nested('failed/2', 'bash'), status: 'error' }] },
    conflict: { details: { calls: [{ id: 'conflict/1', name: 'read', status: 'ok' }] } },
  })) {
    const { complete = true, calls = [nested(id + '/1', 'write', 'b.ts')], details } = overrides
    f.pair(id, 'codemode', 'decoy.ts', { nestedCalls: { complete, calls }, details })
  }
  assert.equal(f.collect(), undefined)
})

test('rejects unsafe project paths and keeps the twelve latest distinct receipts with an omission count', () => {
  const f = fixture()
  f.anchor()
  const invalid = ['.', '../outside', resolve('..', 'other'), '@../outside', '~/outside', 'file:///private', 'C:\\outside', './C:/outside', 'a\nb', 'a\0b', 'a\u2028b', 'x'.repeat(257)]
  invalid.forEach((path, i) => f.pair('invalid' + i, 'edit', path))
  assert.equal(f.collect(), undefined)
  const changes = Array.from({ length: 14 }, (_, i) => ({ path: i + '.ts', sourceId: f.pair('change' + i, 'write', i + '.ts') }))
  const sourceId = f.pair('last', 'edit', '@./0.ts')
  assert.deepEqual(f.collect(), { changes: [...changes.slice(3), { path: '0.ts', sourceId }], omittedChanges: 2 })
})

test('source entry IDs must be unique, single-line and bounded before delivery', () => {
  const f = fixture()
  const anchor = f.anchor()
  f.pair('direct', 'edit', 'x'.repeat(256))
  const branch = f.session.getBranch()
  const collect = id => collectChangeEvidence({
    ...f.ctx,
    sessionManager: {
      getSessionId: () => f.identity.sessionId,
      getBranch: () => [...branch.slice(0, -1), { ...branch.at(-1), id }],
    },
  }, f.identity)
  for (const id of [anchor, 'x\ny', 'x'.repeat(257), ' '])
    assert.equal(collect(id), undefined)
  assert.deepEqual(collect('x'.repeat(256)).changes, [{ path: 'x'.repeat(256), sourceId: 'x'.repeat(256) }])
})
