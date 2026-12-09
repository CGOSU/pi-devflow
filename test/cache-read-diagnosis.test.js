import '../scripts/test-bootstrap.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { describeCacheReadDrop } from '../extensions/diagnostics/cache-read-diagnosis.ts'

const comparable = { comparisonScope: 'same-runtime-only', comparisonState: 'comparable' }

test('a changed item is explained using its one-based position, matched prefix and observed field changes', () => {
  const text = describeCacheReadDrop({ ...comparable, contextPrefixChange: 'changed', contextFirstChange: 24, contextMatchedPrefixItems: 24, contextFirstChangeBeforeType: 'function_call', contextFirstChangeAfterType: 'function_call_output', modelChange: 'changed', systemChange: 'changed', toolsChange: 'changed', cacheKeyChange: 'changed' })
  assert.match(text, /前 24 项相同/)
  assert.match(text, /第 25 项/)
  assert.match(text, /工具调用.*工具结果/)
  for (const field of ['模型', '系统指令', '工具声明', '缓存键'])
    assert.ok(text.includes(field))
  assert.match(text, /服务端.*原因/)
})

test('append, truncation and complete identity describe different observations', () => {
  const base = { ...comparable, contextMatchedPrefixItems: 17, contextFirstChange: 17 }
  assert.match(describeCacheReadDrop({ ...base, contextPrefixChange: 'appended', contextFirstChangeBeforeType: 'end', contextFirstChangeAfterType: 'user' }), /原有 17 项.*第 18 项.*追加.*用户消息/)
  assert.match(describeCacheReadDrop({ ...base, contextPrefixChange: 'shortened', contextFirstChangeBeforeType: 'assistant', contextFirstChangeAfterType: 'end' }), /前 17 项.*第 18 项.*助手消息.*截/)
  assert.match(describeCacheReadDrop({ ...comparable, contextPrefixChange: 'same', contextMatchedPrefixItems: 17 }), /全部 17 项.*相同/)
})

test('bounded evidence distinguishes a verified partial prefix from unknown or incomparable baselines', () => {
  const partial = describeCacheReadDrop({ ...comparable, contextPrefixChange: 'unknown-partial', contextMatchedPrefixItems: 32 })
  assert.match(partial, /前 32 项相同/)
  assert.match(partial, /其余.*未能|其余.*无法/)
  for (const [comparisonState, why] of [['unknown-no-baseline', /基准|基线|上一请求/], ['unknown-overlap', /重叠/]]) {
    const text = describeCacheReadDrop({ comparisonState, contextPrefixChange: 'changed', contextFirstChange: 2, modelChange: 'changed' })
    assert.match(text, why)
    assert.doesNotMatch(text, /第 3 项|模型.*变/)
  }
  const missing = describeCacheReadDrop({ ...comparable, contextPrefixChange: 'unknown-missing', toolsChange: 'changed' })
  assert.match(missing, /输入.*缺失|缺少.*输入/)
  assert.match(missing, /工具声明/)
})

test('old segment-only records, untrusted labels and invalid numbers do not invent item evidence or leak free text', () => {
  const older = describeCacheReadDrop({ ...comparable, contextPrefixChange: 'changed', contextFirstChange: 2 })
  assert.match(older, /第 3 个区段/)
  assert.doesNotMatch(older, /第 3 项/)
  const row = { ...comparable, contextPrefixChange: 'changed', contextMatchedPrefixItems: 0, contextFirstChange: 0, contextFirstChangeBeforeType: 'constructor', contextFirstChangeAfterType: 'private-sentinel' }
  assert.doesNotMatch(describeCacheReadDrop(row), /constructor|private-sentinel/)
  assert.doesNotMatch(describeCacheReadDrop({ ...row, contextFirstChange: Number.MAX_SAFE_INTEGER, contextMatchedPrefixItems: -1 }), /9007199|-1/)
  assert.doesNotMatch(describeCacheReadDrop({ ...row, contextPrefixChange: 'private-sentinel' }), /private-sentinel/)
})
