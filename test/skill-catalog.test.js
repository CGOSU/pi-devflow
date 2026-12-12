import assert from 'node:assert/strict'
import test from 'node:test'
import { diffCatalog, matchCatalog, MAX_CATALOG_BYTES, parseCatalog, resourceStatus } from '../src/skill-catalog.ts'

const extension = { id: 'pi-devflow', kind: 'extension', source: 'git:github.com/CGOSU/pi-devflow@dist', names: ['pi-init-role-routing'] }
const vue = { id: 'vue', kind: 'skill', language: 'ts-js', dependency: 'vue', source: 'git:github.com/example/skills', names: ['vue-*', 'vue'] }
const go = { id: 'go', kind: 'skill', language: 'go', source: 'git:github.com/example/go', names: ['golang-*'] }

function catalog(...resources) {
  return parseCatalog(JSON.stringify({ version: 1, resources }))
}

test('通用项始终可选，语言和框架须在同一目标上匹配，多目标命中仅列一次', () => {
  const entries = catalog(extension, vue, go)
  const targets = [{ language: 'go', dependencies: ['vue'] }, { language: 'ts-js', dependencies: ['react'] }]
  assert.deepEqual(matchCatalog(entries, []), [extension])
  assert.deepEqual(matchCatalog(entries, targets), [extension, go])
  const web = { language: 'ts-js', dependencies: ['vue'] }
  assert.deepEqual(matchCatalog(entries, [...targets, web, web]), [extension, vue, go])
})

test('仅对当前匹配项比较增删与版本、要求变化，不把来源别名或排列变化当作重复安装', () => {
  const previous = catalog(vue, extension).resources
  const alias = { ...extension, source: 'git:github.com/cgosu/pi-init.git@dist' }
  const equivalent = catalog(alias, { ...vue, required: false, names: ['vue', 'vue-*'] })
  assert.deepEqual(diffCatalog(previous, equivalent.resources), { added: [], changed: [], removed: [] })
  const next = { ...extension, source: 'git:github.com/CGOSU/pi-devflow@v2' }
  const matched = matchCatalog(catalog(next, vue, go), [{ language: 'go', dependencies: [] }])
  assert.deepEqual(diffCatalog(previous, matched), {
    added: [go],
    changed: [{ before: extension, after: next }],
    removed: [vue],
  })
  const required = { ...vue, required: true }
  assert.deepEqual(diffCatalog([vue], [required]).changed, [{ before: vue, after: required }])
})

test('区分可见 Skill、已登记包和版本冲突，配套 Skill 单独存在不能证明扩展已安装', () => {
  assert.equal(resourceStatus(go, ['golang-testing'], []), 'reuse')
  assert.equal(resourceStatus(go, ['other-golang-testing'], []), 'missing')
  assert.equal(resourceStatus(go, [], ['https://github.com/example/go.git']), 'configured')
  assert.equal(resourceStatus(extension, [], ['git@github.com:CGOSU/pi-init.git@dist']), 'configured')
  assert.equal(resourceStatus(extension, ['pi-init-role-routing'], []), 'conflict')
  assert.equal(resourceStatus(extension, [], ['git:github.com/CGOSU/pi-devflow@DIST']), 'conflict')
  const npm = catalog({ kind: 'extension', id: 'fff', source: 'npm:@ff-labs/pi-fff' }).resources[0]
  assert.equal(resourceStatus(npm, [], [npm.source]), 'configured')
  assert.equal(resourceStatus(npm, [], [npm.source + '@1.2.3']), 'conflict')
  assert.equal(resourceStatus(npm, [], [npm.source + '@^1.0.0']), 'conflict')
})

test('仅未约束的项目 Skill 接受同源精确固定，混合版本和显式约束仍需核对', () => {
  const git = 'git@github.com:Example/go.git@' + 'a'.repeat(40)
  const npm = { ...go, source: 'npm:@example/go' }
  const pin = npm.source + '@1.2.3-beta.1+build'
  assert.equal(resourceStatus(go, ['golang-testing'], [], [git]), 'pinned')
  assert.equal(resourceStatus(npm, [], [], [pin]), 'pinned')
  assert.equal(resourceStatus(go, [], [git]), 'conflict')
  assert.equal(resourceStatus({ ...go, source: go.source + '@main' }, [], [], [git]), 'conflict')
  assert.equal(resourceStatus({ ...npm, kind: 'extension' }, [], [], [pin]), 'conflict')
  assert.equal(resourceStatus(npm, [], [npm.source], [pin]), 'conflict')
  for (const ref of ['latest', '^1.2.3', '1.2', '1.02.3', '1.2.3-01', '1.2.3-x+'])
    assert.equal(resourceStatus(npm, [], [], [npm.source + '@' + ref]), 'conflict')
  for (const ref of ['main', 'v1.2.3', 'a'.repeat(7), 'b'.repeat(40)])
    assert.equal(resourceStatus(go, [], [], [git, go.source + '@' + ref]), 'conflict')
})

test('无效清单整体拒绝，防止解析失败或重复项被解释为删除', () => {
  for (const raw of ['', '{"version":2,"resources":[]}', '{"version":1,"resources":{}}', ' '.repeat(MAX_CATALOG_BYTES + 1)])
    assert.throws(() => parseCatalog(raw))
  for (const change of [
    { names: [] },
    { names: ['*'] },
    { names: ['vue-*-'] },
    { names: ['vue', 'vue'] },
    { names: undefined },
    { names: Array.from({ length: 129 }, (_, index) => `vue-${index}`) },
    { kind: 'script' },
    { id: 'a*' },
    { language: undefined },
    { language: 'unknown' },
    { required: 'yes' },
    { install: 'run' },
    { dependency: '../../foo' },
    { source: 'git:github.com/example/..' },
    { source: 'git:github.com/example/pkg@--option' },
    { source: 'git:github.com/example/pkg@../foo' },
    { source: 'git:github.com/example/pkg%2fother' },
    { source: 'npm:x && echo unsafe' },
    { source: 'npm:foo@file:data' },
    { source: './local' },
  ]) {
    assert.throws(() => catalog(extension, { ...vue, ...change }))
  }
  assert.throws(() => catalog(go, { ...vue, id: go.id }))
  assert.throws(() => catalog(extension, { ...extension, id: 'legacy', source: 'git:github.com/CGOSU/pi-init@dist' }))
})
