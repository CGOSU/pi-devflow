import assert from 'node:assert/strict'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { callToolCall, createExtensionHarness } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

async function selectRole(harness, role) {
  const tool = harness.tools.find(item => item.name === 'switch_role')
  const result = await tool.execute('switch-' + role, { role }, undefined, undefined, harness.context)
  assert.equal(result.details.role, role)
}

const edits = [{ oldText: 'old', newText: 'updated' }]

test('文档角色可查源码、改文档和版本并使用收尾工具，直接与嵌套源码写入都被拒绝', async () => {
  const harness = createExtensionHarness()
  await selectRole(harness, 'docs-commit')
  for (const [tool, input] of [
    ['read', { path: 'src/index.ts' }],
    ['write', { path: 'src/README.md', content: '文档' }],
    ['edit', { path: 'package.json', edits }],
    ['bash', { command: 'git status --short' }],
    ['browser', { command: 'snapshot' }],
  ]) {
    assert.equal(await callToolCall(harness, tool, input), undefined, tool)
  }
  for (const path of ['docs/sample.ts', 'modules/App.Vue', 'test/example.test.cjs', 'api/store.go', 'Makefile']) {
    const direct = await callToolCall(harness, 'edit', { path, edits })
    assert.equal(direct?.block, true, path)
    assert.match(direct.reason, /developer-test/)
    const nested = await callToolCall(harness, 'write', { path, content: 'updated' }, { parentToolCallId: 'codemode' })
    assert.equal(nested?.block, true, path)
  }
  assert.equal(harness.aborts.length, 0)
  await selectRole(harness, 'developer-test')
  assert.equal(await callToolCall(harness, 'edit', { path: 'src/index.ts', edits }), undefined)
})

test('文档写入检查实际文件目标，避免文件 URL 和链接掩盖源码', async () => {
  await withTempDirectory(async (cwd) => {
    const harness = createExtensionHarness([], { cwd, trusted: true })
    await selectRole(harness, 'docs-commit')
    const script = join(cwd, 'script.py')
    await writeFile(script, 'old')
    await writeFile(join(cwd, 'guide.md'), 'old')
    await symlink('guide.md', join(cwd, 'readme.txt'))
    assert.equal(await callToolCall(harness, 'edit', { path: '@readme.txt', edits }), undefined)
    await symlink(script, join(cwd, 'guide.txt'))
    await symlink('missing.ts', join(cwd, 'missing.txt'))
    for (const path of ['@guide.txt', 'missing.txt', pathToFileURL(script).href + '#guide.txt']) {
      assert.equal((await callToolCall(harness, 'write', { path, content: 'updated' }))?.block, true, path)
    }
  })
})
