import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

const plugin = { id: 'plugin', kind: 'extension', source: 'npm:plugin' }

async function fixture(run) {
  await withTempDirectory(async (dir) => {
    const agent = join(dir, 'agent')
    const guide = join(dir, 'skill-config')
    const cwd = join(dir, 'project')
    const baseline = join(agent, 'devflow-skills')
    const catalog = join(guide, 'references', 'catalog.json')
    const setCatalog = resources => writeFile(catalog, JSON.stringify({ version: 1, resources }))
    await mkdir(agent)
    await mkdir(join(cwd, '.pi'), { recursive: true })
    await mkdir(join(guide, 'references'), { recursive: true })
    const path = join(guide, 'SKILL.md')
    await writeFile(path, '---\nname: skill-config\ndescription: test guide\n---\n')
    await setCatalog([plugin])
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agent
    try {
      const commands = [{ source: 'skill', name: 'skill:skill-config', sourceInfo: { path, scope: 'user' } }]
      const options = { cwd, mode: 'tui', trusted: true, getCommands: () => commands }
      const h = createExtensionHarness([], options)
      const skills = async (action = '') => {
        await h.commands.get('devflow').handler(`skills ${action}`, h.context)
        return h.notifications.at(-1)?.message
      }
      const start = async () => {
        h.notifications.length = 0
        await emitExtensionEvent(h, 'session_start', { reason: 'startup' })
        return h.notifications.some(item => item.message.includes('/devflow skills'))
      }
      await run({ h, options, commands, skills, start, baseline, setCatalog, catalog, cwd, agent })
    }
    finally {
      process.env.PI_CODING_AGENT_DIR = previous
    }
  })
}

async function chooseInitialization({ h, options }, action) {
  const steps = ['初始化（可选）', action]
  options.custom = ({ component }) => {
    if (!steps.length)
      return component.handleInput('\u001b')
    for (let attempt = 0; attempt < 10; attempt++) {
      if (component.render(120).some(line => line.trim() === `→ ${steps[0]}`)) {
        steps.shift()
        return component.handleInput('\n')
      }
      component.handleInput('\u001b[B')
    }
    component.handleInput('\u001b')
  }
  await h.commands.get('devflow').handler('', h.context)
  assert.deepEqual(steps, [])
}

test('初始化菜单按所选范围调用并展开 skill-config，不创建协作文件', () => fixture(async (env) => {
  env.h.branch.push({ type: 'message', message: { role: 'user', content: '继续配置项目' } })
  await env.start()
  const actions = ['配置项目', '配置本机']
  for (const action of actions)
    await chooseInitialization(env, action)
  assert.deepEqual(env.h.sentUserMessages.map(item => item.message), [
    '/skill:skill-config 配置项目并配置 mise',
    '/skill:skill-config 配置本机',
  ])
  assert.ok(env.h.sentUserMessages.every(item => item.options?.expandPromptTemplates === true))
  assert.equal(env.h.branch.findLast(item => item.customType === 'pi-init-role-recovery')?.data.status, 'pending')
  await assert.rejects(readFile(join(env.cwd, 'AGENTS.md')), { code: 'ENOENT' })
}))

test('菜单查看和确认只记录基准，核查操作保留单独授权', () => fixture(async (env) => {
  await chooseInitialization(env, '查看资源差异')
  assert.match(env.h.notifications.at(-1).message, /首次检查/)
  await chooseInitialization(env, '确认已审阅')
  assert.equal((await readdir(env.baseline)).length, 1)
  assert.equal(env.h.sentUserMessages.length, 0)
  await chooseInitialization(env, '核查资源与 mise')
  assert.match(env.h.sentUserMessages[0].message, /不授权/)
}))

test('忙碌、未受信任或指南缺失时不发起配置，项目指南不能配置本机', () => fixture(async (env) => {
  env.options.isIdle = false
  await chooseInitialization(env, '配置项目')
  env.options.isIdle = true
  env.options.trusted = false
  await chooseInitialization(env, '配置项目')
  env.options.trusted = true
  env.commands[0].sourceInfo.scope = 'project'
  await chooseInitialization(env, '配置本机')
  env.commands.length = 0
  await chooseInitialization(env, '配置项目')
  assert.equal(env.h.sentUserMessages.length, 0)
}))

test('受信任时才检查清单，确认后无变化不再提醒，过期预览不能写入基准', () => fixture(async ({ options, skills, start, baseline, setCatalog }) => {
  options.trusted = false
  assert.equal(await start(), false)
  await skills('ack')
  options.trusted = true
  assert.equal(await start(), true)
  await skills('ack')
  await assert.rejects(readdir(baseline), { code: 'ENOENT' })
  await skills('ack')
  const [file] = await readdir(baseline)
  const saved = () => readFile(join(baseline, file), 'utf8')
  const before = await saved()
  assert.equal(await start(), false)
  await setCatalog([{ ...plugin, source: 'npm:plugin@2' }])
  assert.equal(await start(), true)
  await skills()
  await setCatalog([{ ...plugin, source: 'npm:plugin@3' }])
  assert.match(await skills('ack'), /plugin@3/)
  assert.equal(await saved(), before)
  await skills('ack')
  assert.equal(JSON.parse(await saved()).resources[0].source, 'npm:plugin@3')
}))

test('项目描述和排版不触发启动提醒，但不能确认过期预览；旧基准需显式重审', () => fixture(async ({ cwd, start, skills, baseline }) => {
  const file = join(cwd, 'package.json')
  await writeFile(file, '{"dependencies":{"vue":"3","vite":"6"}}')
  await start()
  await skills()
  await skills('ack')
  const path = join(baseline, (await readdir(baseline))[0])
  const saved = () => readFile(path, 'utf8')
  const before = await saved()
  const manifest = { description: 'text', dependencies: { vite: '6', vue: '3' } }
  await writeFile(file, JSON.stringify(manifest, null, 2))
  assert.equal(await start(), false)
  manifest.dependencies.vue = '2'
  await writeFile(file, JSON.stringify(manifest))
  assert.equal(await start(), true)
  await skills()
  await writeFile(file, JSON.stringify(manifest, null, 2))
  await skills('ack')
  assert.equal(await saved(), before)
  await writeFile(file, '{')
  await skills('ack')
  assert.equal(await saved(), before)
  await writeFile(file, JSON.stringify(manifest))
  const legacy = JSON.stringify({ ...JSON.parse(before), fingerprint: 'a'.repeat(64) })
  await writeFile(path, legacy)
  assert.equal(await start(), true)
  assert.equal(await saved(), legacy)
  await skills()
  await skills('ack')
  assert.equal(await start(), false)
}))

test('只读查看项目固定的 Skill，不把用户级不同版本当成项目固定', () => fixture(async ({ skills, baseline, cwd, agent, setCatalog, h }) => {
  await setCatalog([
    { ...plugin, kind: 'skill', names: ['plugin'] },
    { id: 'docs', kind: 'skill', source: 'git:github.com/example/docs', names: ['docs'] },
  ])
  const local = join(cwd, '.pi', 'settings.json')
  const settings = JSON.stringify({ packages: [{ source: 'npm:plugin@1.2.3', skills: [] }, 'https://github.com/example/docs.git@' + 'f'.repeat(40)] })
  await writeFile(local, settings)
  const report = await skills()
  assert.match(report, /plugin .*项目已固定.*核对归属与启用/)
  assert.match(report, /docs .*项目已固定/)
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ packages: ['npm:plugin@1.0.0'] }))
  assert.match(await skills(), /plugin .*来源或版本待核对/)
  assert.equal(await readFile(local, 'utf8'), settings)
  await assert.rejects(readdir(baseline), { code: 'ENOENT' })
  assert.equal(h.sentUserMessages.length, 0)
}))

test('同源包切换启用筛选或安装范围后需重新审阅，无关设置不使预览过期', () => fixture(async ({ skills, baseline, cwd, agent }) => {
  const local = join(cwd, '.pi', 'settings.json')
  const global = join(agent, 'settings.json')
  const packages = [{ source: plugin.source, extensions: ['src/index.ts'] }]
  await writeFile(local, JSON.stringify({ packages: [{ source: plugin.source, extensions: [] }] }))
  await skills()
  await writeFile(local, JSON.stringify({ packages }))
  await skills('ack')
  await assert.rejects(readdir(baseline), { code: 'ENOENT' })
  await unlink(local)
  await writeFile(global, JSON.stringify({ packages }))
  await skills('ack')
  await assert.rejects(readdir(baseline), { code: 'ENOENT' })
  await writeFile(global, JSON.stringify({ packages, theme: 'dark' }))
  await skills('ack')
  assert.equal((await readdir(baseline)).length, 1)
}))

test('保留禁用的扩展和移出清单的安装，sync 仅在空闲时发起核查', () => fixture(async ({ h, options, skills, setCatalog, cwd }) => {
  const settings = join(cwd, '.pi', 'settings.json')
  const disabled = JSON.stringify({ packages: [{ source: plugin.source, extensions: [] }] })
  await writeFile(settings, disabled)
  const ledger = join(cwd, '.pi', 'skill-config.installed.json')
  const record = JSON.stringify({ version: 1, installed: [{ id: plugin.id, name: plugin.id, source: plugin.source, revision: '1.0.0', location: 'plugin', digest: 'a'.repeat(64) }] })
  await writeFile(ledger, record)
  assert.match(await skills(), /已登记|禁用/)
  await skills('ack')
  await setCatalog([{ id: 'pi-devflow', kind: 'extension', source: 'git:github.com/CGOSU/pi-devflow@dist' }])
  const report = await skills()
  assert.match(report, /pi-devflow.*当前会话已加载/)
  assert.match(report, /移除.*plugin/)
  options.isIdle = false
  await skills('sync')
  options.isIdle = true
  options.trusted = false
  await skills('sync')
  assert.equal(h.sentUserMessages.length, 0)
  options.trusted = true
  await skills('sync')
  assert.equal(h.sentUserMessages.length, 1)
  assert.match(h.sentUserMessages[0].message, /不授权/)
  assert.equal(await readFile(settings, 'utf8'), disabled)
  assert.equal(await readFile(ledger, 'utf8'), record)
}))

test('指南缺失、清单或安装记录损坏时保留已审阅基准', () => fixture(async ({ h, skills, baseline, commands, catalog, setCatalog, cwd }) => {
  await skills()
  await skills('ack')
  const [file] = await readdir(baseline)
  const saved = () => readFile(join(baseline, file), 'utf8')
  const before = await saved()
  await setCatalog([])
  await skills()
  await unlink(catalog)
  await skills('ack')
  await writeFile(catalog, '{')
  await skills('sync')
  await setCatalog([])
  const ledger = join(cwd, '.pi', 'skill-config.installed.json')
  await writeFile(ledger, '{}')
  await skills('sync')
  await unlink(ledger)
  await unlink(commands[0].sourceInfo.path)
  await skills('sync')
  assert.equal(h.sentUserMessages.length, 0)
  commands.length = 0
  assert.match(await skills(), /pi-skill-config/)
  assert.equal(await saved(), before)
}))
