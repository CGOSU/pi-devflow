import assert from 'node:assert/strict'
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { detectSkillProject, readLocalManifest } from '../src/skill-project.ts'
import { withTempDirectory } from './support/temp-directory.js'

test('从当前子项目读取直接依赖，不穿过内嵌 Git 边界，不遍历其他成员', async () => {
  await withTempDirectory(async (root) => {
    const web = join(root, 'web')
    const src = join(web, 'src')
    await mkdir(src, { recursive: true })
    await mkdir(join(root, '.git'))
    await writeFile(join(root, 'Cargo.toml'), '[workspace]\nmembers = []\n[workspace.dependencies]\naxum = "0.8"')
    await writeFile(join(web, 'package.json'), JSON.stringify({
      dependencies: { vue: '^3' },
      devDependencies: { vitest: '*' },
      overrides: { react: '*' },
    }))
    const first = await detectSkillProject(src)
    assert.equal(first.directory, web)
    assert.deepEqual(first.targets, [{ language: 'ts-js', dependencies: ['vitest', 'vue'] }])
    assert.deepEqual(await detectSkillProject(web), first)
    assert.deepEqual((await detectSkillProject(root)).targets, [])
    await writeFile(join(web, 'package.json'), '{"dependencies":{"vue":"^2"},"devDependencies":{"vitest":"*"}}')
    assert.notEqual((await detectSkillProject(src)).fingerprint, first.fingerprint)
    await writeFile(join(src, '.git'), 'gitdir: elsewhere')
    assert.deepEqual((await detectSkillProject(src)).targets, [])
  })
})

test('纯 Pi 指南保留成员边界，不遮蔽同层 Go 或实际 JS/TS 源码', async () => {
  await withTempDirectory(async (dir) => {
    await mkdir(join(dir, '.git'))
    await writeFile(join(dir, 'package.json'), '{"dependencies":{"vue":"3"}}')
    const member = join(dir, 'guide')
    await mkdir(member)
    await writeFile(join(member, 'package.json'), JSON.stringify({
      name: 'pi-skill-config',
      private: true,
      pi: { skills: ['./SKILL.md'] },
    }))
    assert.deepEqual((await detectSkillProject(member)).targets, [])
    await writeFile(join(member, 'go.mod'), 'module example.com/guide')
    assert.deepEqual((await detectSkillProject(member)).targets.map(t => t.language), ['go'])
    await mkdir(join(member, 'src'))
    await writeFile(join(member, 'src', 'tool.ts'), '')
    assert.deepEqual((await detectSkillProject(member)).targets.map(t => t.language), ['ts-js', 'go'])
  })
})

test('同层语言分别匹配，排除 go.mod 间接依赖和 Cargo 的共享候选依赖', async () => {
  await withTempDirectory(async (dir) => {
    await writeFile(join(dir, 'go.mod'), [
      'module example.com/web',
      'require (',
      '  example.com/router v1.0.0',
      '  example.com/other v1.2.3 // indirect',
      ')',
      'require example.com/api v0.1.3',
      'replace example.com/unused => ../local',
    ].join('\n'))
    await writeFile(join(dir, 'Cargo.toml'), [
      '[package]',
      'name = "tools"',
      '[dependencies]',
      'web = { package = "axum", version = "0.8" }',
      '[workspace.dependencies]',
      'clap = "4"',
    ].join('\n'))
    assert.deepEqual((await detectSkillProject(dir)).targets, [
      { language: 'go', dependencies: ['example.com/api', 'example.com/router'] },
      { language: 'rust', dependencies: ['axum'] },
    ])
    const sub = join(dir, 'other')
    await mkdir(sub)
    assert.deepEqual((await detectSkillProject(sub)).targets, [])
  })
})

test('有歧义、链接或超过大小限制的清单不推断为依赖移除，也不泄漏清单内容', async () => {
  await withTempDirectory(async (dir) => {
    const file = join(dir, 'package.json')
    for (const content of ['{"private-sentinel"', '{"dependencies":[]}', ' '.repeat(256 * 1024) + '{}']) {
      await writeFile(file, content)
      await assert.rejects(detectSkillProject(dir), error => !error.message.includes('private-sentinel'))
    }
    await unlink(file)
    await symlink(dir, file, 'junction')
    await assert.rejects(detectSkillProject(dir))
  })
})

test('本地清单按字节限制读取，父目录链接不会被当作可用目录或缺项', async () => {
  await withTempDirectory(async (dir) => {
    const path = join(dir, 'catalog.json')
    assert.equal(await readLocalManifest(path), undefined)
    assert.equal(await readLocalManifest(join(dir, 'missing', 'catalog.json')), undefined)
    await writeFile(path, '中')
    assert.equal(await readLocalManifest(path, 3), '中')
    await assert.rejects(readLocalManifest(path, 2))
    await symlink(dir, join(dir, 'alias'), 'junction')
    await assert.rejects(readLocalManifest(join(dir, 'alias', 'catalog.json')))
  })
})
