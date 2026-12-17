import assert from 'node:assert/strict'
import test from 'node:test'
import { NO_EDIT_READ_THRESHOLD as threshold, registerNoEditReadGuard } from '../extensions/no-edit-read-guard.ts'

function fixture(willPreview) {
  const handlers = new Map()
  registerNoEditReadGuard({ on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]) }, willPreview)
  let id = 0
  async function emit(name, event) {
    let result
    for (const fn of handlers.get(name) ?? []) result = (await fn(event, { cwd: '/repo' })) ?? result
    return result
  }
  async function start(input, toolName = 'read', extra = {}) {
    const call = { toolName, toolCallId: String(++id), input, ...extra }
    await emit('tool_call', call)
    return (text, result = {}) => emit('tool_result', { ...call, content: [{ type: 'text', text }], isError: false, ...result })
  }
  async function read(text = 'body', input = { path: 'a' }, result) {
    return (await start(input))(text, result)
  }
  return { emit, start, read }
}

const page = (body, end, total) => end === total ? body : `${body}\n\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]`

test('精简预览不把中间正文标记为模型已读', async () => {
  const f = fixture((id, body) => id === '1' && body.includes('middle'))
  await f.read('a'.repeat(5000) + '\nmiddle\n' + 'b'.repeat(5000))
  for (let n = 0; n < threshold; n++)
    assert.equal(await f.read(page('middle', 2, 3), { path: 'a', offset: 2 }), undefined)
  assert.match((await f.read(page('middle', 2, 3), { path: 'a', offset: 2 })).content[1].text, /NO_EDIT_PROGRESS/)
})

test('different pages and partly new ranges are progress, even when lines have identical text; covered subranges get only bounded soft hints', async () => {
  const f = fixture()
  const total = 20
  for (let n = 1; n < total; n++) {
    assert.equal(await f.read(page('same\nsame', n + 1, total), { path: 'a', offset: n, limit: 2 }), undefined)
  }
  const hinted = []
  const body = page('same\nsame\nsame', 10, total)
  for (let n = 1; n <= threshold * 3; n++) {
    const res = await f.read(body, { path: '/repo/a', offset: 8, limit: 3 })
    if (res) {
      assert.deepEqual(res.content[0], { type: 'text', text: body })
      assert.match(res.content[1].text, /NO_EDIT_PROGRESS.*8-10.*复用/)
      assert.doesNotMatch(res.content[1].text, /直接修改|暂停|授权/)
      hinted.push(n)
    }
  }
  assert.deepEqual(hinted, [threshold, threshold * 2])
})

test('byte-limited pages cover only returned lines; a changed file or new EOF invalidates old coverage', async () => {
  const f = fixture()
  assert.equal(await f.read('a\nb\n\n[Showing lines 1-2 of 5 (50.0KB limit). Use offset=3 to continue.]', { path: 'a', limit: 5 }), undefined)
  assert.equal(await f.read('c\nd\ne', { path: 'a', offset: 3 }), undefined)
  for (let i = 0; i < threshold - 1; i++) assert.equal(await f.read(page('a\nb', 2, 5)), undefined)
  assert.equal(await f.read(page('a\nB', 2, 5)), undefined)
  for (let i = 0; i < threshold; i++) assert.equal(await f.read('c\nd\ne', { path: 'a', offset: 3 }), undefined)
  assert.equal(await f.read(page('c\nd\ne', 5, 9), { path: 'a', offset: 3 }), undefined)
})

test('a recognized native byte-limit footer can establish coverage without retaining its text as a file line', async () => {
  const f = fixture()
  await f.read('a\nb\n\n[Showing lines 1-2 of 5 (50.0KB limit). Use offset=3 to continue.]', { path: 'a', limit: 5 }, { details: { truncation: { truncated: true } } })
  for (let i = 1; i < threshold; i++) assert.equal(await f.read(page('b', 2, 5), { path: 'a', offset: 2 }), undefined)
  const result = await f.read(page('b', 2, 5), { path: 'a', offset: 2 })
  assert.match(result?.content.at(-1)?.text, /NO_EDIT_PROGRESS.*2-2/)
})

test('errors, decorated or ambiguous output and nested codemode reads are not proof of visible coverage', async () => {
  for (const [body, extra] of [
    ['body', { isError: true }],
    ['body', { content: [{ type: 'image' }] }],
    ['body', { structuredContent: { extra: true } }],
    ['body', { details: { unknown: true } }],
    ['body', { content: [{ type: 'text', text: 'body' }, { type: 'text', text: 'hint' }] }],
    ['body…637 tokens truncated…tail', {}],
    ['a\n\n[3 more lines in file. Use offset=9 to continue.]', {}],
  ]) {
    const f = fixture()
    for (let i = 0; i <= threshold; i++) assert.equal(await f.read(body, { path: 'a' }, extra), undefined)
  }
  const f = fixture()
  for (let i = 0; i <= threshold; i++) {
    const done = await f.start({ code: 'text(await tools.read({path:"a"}))' }, 'codemode')
    assert.equal(await (await f.start({ path: 'a' }, 'read', { parentToolCallId: 'outer' }))('body'), undefined)
    assert.equal(await done('body'), undefined)
  }
})

test('mutations, opaque calls and lifecycle boundaries invalidate both coverage and outstanding calls', async () => {
  for (const reset of ['edit', 'write', 'bash', 'codemode', 'agent_start', 'input', 'session_compact']) {
    const f = fixture()
    for (let i = 0; i < threshold; i++) assert.equal(await f.read(), undefined)
    const late = await f.start({ path: 'a' })
    if (['edit', 'write', 'bash', 'codemode'].includes(reset))
      await (await f.start({}, reset))('ok')
    else
      await f.emit(reset, { source: 'interactive', text: '继续' })
    assert.equal(await late('body'), undefined, reset)
    for (let i = 0; i < threshold; i++) assert.equal(await f.read(), undefined, reset)
  }
})

test('parallel requests cannot manufacture repeats from results that were not yet available; unpaired results are ignored', async () => {
  const f = fixture()
  const batch = await Promise.all(Array.from({ length: 35 }, () => f.start({ path: 'a' })))
  for (const done of batch.reverse()) assert.equal(await done('body'), undefined)
  assert.equal(await f.emit('tool_result', { toolCallId: 'unknown', toolName: 'read', content: [{ type: 'text', text: 'body' }], isError: false }), undefined)
})
