import assert from 'node:assert/strict'
import test from 'node:test'
import { NO_EDIT_READ_THRESHOLD, isMutationCall, readPathsOf, registerNoEditReadGuard } from '../extensions/no-edit-read-guard.ts'

function fixture() {
  const handlers = new Map()
  registerNoEditReadGuard({ on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]) })
  const ctx = { cwd: '/repo' }
  let id = 0
  const emit = async (name, event = {}) => {
    let result
    for (const fn of handlers.get(name) ?? []) result = (await fn(event, ctx)) ?? result
    return result
  }
  async function call(toolName, input, isError = false) {
    const toolCallId = String(++id)
    await emit('tool_call', { toolName, toolCallId, input })
    return emit('tool_result', { toolName, toolCallId, content: [{ type: 'text', text: 'body' }], isError })
  }
  return { emit, call }
}
const codemodeRead = path => ({ code: `const r=await Promise.all([tools.read({path:"${path}",offset:1,limit:40})]);text(r);` })

test('识别原生 read、codemode 字面量路径和修改调用', () => {
  assert.deepEqual(readPathsOf('read', { path: ' a.ts ' }), ['a.ts'])
  assert.deepEqual(
    readPathsOf('codemode', { code: `tools.read({path:"a.scss"});tools.read({ offset: 1, "path": 'b.vue' });tools.read({subpath:"skip.ts"});for(const p of x) tools.read({path:p})` }),
    ['a.scss', 'b.vue'],
  )
  assert.deepEqual(readPathsOf('bash', { command: 'cat a' }), [])
  assert.equal(isMutationCall('edit', {}), true)
  assert.equal(isMutationCall('codemode', { code: 'await tools.edit({path:\'a\'})' }), true)
  assert.equal(isMutationCall('codemode', codemodeRead('a')), false)
})

test('同一文件无修改重复读取到阈值时追加一次软提示，第二次在两倍阈值，之后不再提示；失败结果不误发提示', async () => {
  const f = fixture()
  for (let i = 1; i < NO_EDIT_READ_THRESHOLD; i++) await f.call('read', { path: 'src/p.scss' })
  assert.equal(await f.call('read', { path: 'src/p.scss' }, true), undefined)
  const hinted = []
  for (let i = NO_EDIT_READ_THRESHOLD + 1; i <= NO_EDIT_READ_THRESHOLD * 4; i++) {
    const result = await f.call(i % 2 ? 'read' : 'codemode', i % 2 ? { path: 'src/p.scss' } : codemodeRead('/repo/src/p.scss'))
    if (result) {
      hinted.push(i)
      assert.deepEqual(result.content[0], { type: 'text', text: 'body' })
      const hint = result.content[1].text
      assert.match(hint, /NO_EDIT_PROGRESS.*src\/p\.scss.*先按公共职责路由交 architect 判断.*仍无法判断.*向用户/)
      assert.match(hint, /工作流.*安全边界.*缺少授权.*暂停.*只读/)
    }
  }
  assert.deepEqual(hinted, [NO_EDIT_READ_THRESHOLD + 1, NO_EDIT_READ_THRESHOLD * 2])
})

test('过期或未关联的读取结果不会消耗提示额度', async () => {
  const f = fixture()
  for (let i = 1; i < NO_EDIT_READ_THRESHOLD; i++) await f.call('read', { path: 'a.ts' })
  for (let i = 0; i < 33; i++) {
    await f.emit('tool_call', {
      toolName: 'read',
      toolCallId: `pending-${i}`,
      input: { path: 'a.ts' },
    })
  }
  assert.equal(
    await f.emit('tool_result', { toolName: 'read', toolCallId: 'pending-0' }),
    undefined,
  )
  assert.equal(await f.emit('tool_result', { toolName: 'read' }), undefined)
  const result = await f.emit('tool_result', { toolName: 'read', toolCallId: 'pending-32' })
  assert.match(result?.content.at(-1)?.text, /NO_EDIT_PROGRESS/)
})

test('修改、新回合或外部输入会重置计数；不同文件分别计数', async () => {
  for (const resetBy of ['edit', 'codemode-edit', 'agent_start', 'input']) {
    const f = fixture()
    for (let i = 1; i < NO_EDIT_READ_THRESHOLD; i++) await f.call('read', { path: 'a.ts' })
    if (resetBy === 'edit')
      await f.call('edit', { path: 'a.ts' })
    else if (resetBy === 'codemode-edit')
      await f.call('codemode', { code: 'await tools.write({path:\'b\'})' })
    else await f.emit(resetBy, { source: 'interactive', text: '继续' })
    assert.equal(await f.call('read', { path: 'a.ts' }), undefined, resetBy)
  }
  const f = fixture()
  for (let i = 1; i < NO_EDIT_READ_THRESHOLD; i++) {
    assert.equal(await f.call('read', { path: 'a.ts' }), undefined)
    assert.equal(await f.call('read', { path: 'b.ts' }), undefined)
  }
})
