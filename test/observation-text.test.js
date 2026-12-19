import assert from 'node:assert/strict'
import test from 'node:test'
import { observationPage, previewText, searchObservation } from '../src/observation-text.ts'

const id = 'df_0123456789abcdef01234567'

test('范围回查只返回指定的 UTF-8 半开区间，分页可终止且不会拆字', () => {
  const source = 'A中' + '🚀'.repeat(1100) + 'tail'
  const page = observationPage(source, 1, 4404)
  assert.equal(page.eof, false)
  assert.equal(page.nextOffset, 4096)
  const last = observationPage(source, page.nextOffset, 4404)
  assert.equal(last.eof, true)
  assert.equal(last.nextOffset, 4404)
  assert.equal(page.text + last.text, source.slice(1, -4))
  assert.equal(observationPage(source, 1, 6).text, '中')
  assert.equal(observationPage(source, 4404, 9999).text, 'tail')
  for (const end of [0, 1, 2, 1.5, Number.NaN, Infinity])
    assert.throws(() => observationPage(source, 1, end), RangeError)
})

test('精简预览保留首尾、错误和退出码，注明原文字节数和查询方法', () => {
  const head = '起点' + '中'.repeat(1800)
  const tail = '🚀'.repeat(1400) + '终点'
  const text = [head, 'FAIL test.ts:20', 'TypeError: failure', '测试失败', 'exit_code: 2', tail].join('\n')
  const preview = previewText(text, id, 'bash')
  const references = ['已精简', String(Buffer.byteLength(text)), id, 'tools.devflow_obs_recall', 'tools.devflow_obs_search']
  const evidence = ['起点', 'FAIL test.ts:20', 'TypeError: failure', '测试失败', 'exit_code: 2', '终点']
  for (const piece of [...references, ...evidence])
    assert.ok(preview.includes(piece), piece)
  const [, start, end] = preview.match(/offset:(\d+),end:(\d+)/)
  const data = Buffer.from(text)
  assert.ok(preview.includes(data.toString('utf8', 0, Number(start)) + '\n…'))
  assert.ok(preview.endsWith('…\n' + data.toString('utf8', Number(end))))
  assert.ok(Number(start) <= 1536 && data.length - Number(end) >= 1536)
  assert.doesNotMatch(preview, /�/u)
  assert.ok(Buffer.byteLength(preview) <= 8192)
  const exact = '🚀'.repeat(1536)
  assert.equal(previewText(exact, id, 'read'), exact)
  assert.match(previewText(exact + 'x', id, 'read'), /已精简 read.*6145 字节/)
})

test('大量错误与超长行不挤掉预览结尾或退出码', () => {
  const source = '甲'.repeat(100000) + ' error TS1005: missing ' + '乙'.repeat(100000)
  const text = [source, 'FAIL test\n'.repeat(2000), '退出码 1', '🚀'.repeat(2000), 'end'].join('\n')
  const preview = previewText(text, id, 'codemode')
  assert.ok(Buffer.byteLength(preview) <= 8192)
  assert.doesNotMatch(preview, /�/u)
  assert.match(preview, /error TS1005: missing.*退出码 1.*end/s)
})

test('按字节逐页召回可无损还原多字节文本和换行，拒绝错误偏移', () => {
  const text = 'a'.repeat(4095) + '🚀中文\r\n'.repeat(1000)
  let offset = 0
  const parts = []
  for (;;) {
    const page = observationPage(text, offset)
    assert.equal(page.offset, offset)
    assert.ok(Buffer.byteLength(page.text) <= 4096)
    assert.equal(page.nextOffset, offset + Buffer.byteLength(page.text))
    assert.ok(page.nextOffset > offset)
    parts.push(page.text)
    offset = page.nextOffset
    if (page.eof)
      break
  }
  assert.equal(parts.join(''), text)
  assert.deepEqual(observationPage(text, offset), { offset, nextOffset: offset, text: '', eof: true })
  for (const bad of [-1, 0.5, Number.NaN, 4096, offset + 1]) {
    assert.throws(() => observationPage(text, bad), RangeError)
    assert.throws(() => searchObservation(text, 'a', bad), RangeError)
  }
})

test('字面量搜索按命中行分页，行号和绝对字节偏移可定位原文', () => {
  const text = '第一行\r\n' + '🚀a.*b a.*b\r\n非命中 aZZb\n'.repeat(19)
  let offset = 0
  const found = []
  for (;;) {
    const page = searchObservation(text, 'a.*b', offset)
    assert.ok(page.matches.length <= 8)
    assert.ok(page.nextOffset > offset)
    found.push(...page.matches)
    offset = page.nextOffset
    if (page.eof)
      break
  }
  assert.equal(offset, Buffer.byteLength(text))
  assert.deepEqual(found.map(hit => hit.line), Array.from({ length: 19 }, (_, i) => 2 * i + 2))
  for (const hit of found) {
    assert.equal(hit.text, '🚀a.*b a.*b')
    assert.match(observationPage(text, hit.offset).text, /^a\.\*b/)
  }
  assert.deepEqual(searchObservation(text, 'A.*B', 0), { matches: [], nextOffset: offset, eof: true })
})

test('超长单行搜索围绕命中截取，拒绝无效查询', () => {
  const prefix = '🚀'.repeat(100000)
  const text = prefix + '答案' + prefix
  const result = searchObservation(text, '答案', 0)
  assert.equal(result.matches[0].offset, Buffer.byteLength(prefix))
  assert.match(result.matches[0].text, /答案/)
  assert.doesNotMatch(result.matches[0].text, /�/u)
  assert.ok(Buffer.byteLength(result.matches[0].text) <= 512)
  assert.equal(result.eof, true)
  for (const query of ['', '跨\n行', '中'.repeat(100)])
    assert.throws(() => searchObservation(text, query, 0), RangeError)
})
