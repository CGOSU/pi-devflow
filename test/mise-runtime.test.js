import assert from 'node:assert/strict'
import { lstat, mkdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fauxAssistantMessage, fauxProvider, getCurrentSystemMessage } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { projectTaskContext } from '../extensions/project-task-context.ts'
import { findProjectTasks } from '../src/project-tasks.ts'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

test('已有项目未识别到 mise 任务时仍加载创建条件，运行钩子不写配置', async () => {
  await withTempDirectory(async (cwd) => {
    await writeFile(join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}')
    const harness = createExtensionHarness([], { cwd, trusted: true })
    const sections = {}
    await emitExtensionEvent(harness, 'before_agent_start', { prompt: '查看项目', systemPromptOptions: { sections } })
    assert.equal(sections.pi_init_project_tasks, undefined)
    assert.match(sections.pi_init_policy, /确认.*没有.*mise 配置.*默认.*创建 `mise\.toml`/)
    await assert.rejects(lstat(join(cwd, 'mise.toml')), { code: 'ENOENT' })
  })
})

test('扩展在子目录识别仓库任务，遇到嵌套 Git 项目或撤销信任时清除提示', async () => {
  await withTempDirectory(async (root) => {
    const cwd = join(root, 'app')
    await mkdir(cwd)
    await mkdir(join(root, '.git'))
    await writeFile(join(root, '.mise.toml'), '[tasks]\ncheck = "echo ok"\n"private-name" = "echo private"')
    await writeFile(join(cwd, 'mise.toml'), '[tools]\nnode = "22"')
    const options = { cwd, trusted: true }
    const harness = createExtensionHarness([], options)
    const sections = {}
    const refresh = async () => {
      await emitExtensionEvent(harness, 'before_agent_start', { prompt: '验证', systemPromptOptions: { sections } })
      return sections.pi_init_project_tasks
    }
    const hint = await refresh()
    assert.match(sections.pi_init_policy, /默认增量验证/)
    assert.match(hint, /不得调用会跑全量的 test 或 check/)
    assert.ok(hint.includes('../.mise.toml'))
    assert.match(hint, /声明了 check/)
    assert.doesNotMatch(hint, /private/)
    options.trusted = false
    assert.equal(await refresh(), undefined)
    options.trusted = true
    await writeFile(join(cwd, '.git'), 'gitdir: ../worktrees/app')
    assert.equal(await refresh(), undefined)
  })
})

test('识别文件任务和自定义 includes，跳过空目录、伪任务文本和损坏的配置', async () => {
  await withTempDirectory(async (cwd) => {
    const ctx = { cwd, isProjectTrusted: () => true }
    const sections = {}
    const refresh = async () => {
      await projectTaskContext({ systemPromptOptions: { sections } }, ctx)
      return sections.pi_init_project_tasks
    }
    const folder = join(cwd, '.mise', 'tasks')
    const config = join(cwd, 'mise.toml')
    await mkdir(folder, { recursive: true })
    await writeFile(config, '[env]\nTEXT = """\n[tasks.test]\n"""')
    assert.equal(await refresh(), undefined)
    await writeFile(config, '[tasks.test')
    assert.equal(await refresh(), undefined)
    await writeFile(join(folder, 'build'), '#!/bin/sh\nexit 1', { mode: 0o755 })
    assert.ok((await refresh()).includes('.mise/tasks/'))
    await writeFile(config, '[task_config]\nincludes = ["private-directory"]')
    const hint = await refresh()
    assert.match(hint, /mise.toml/)
    assert.doesNotMatch(hint, /private-directory/)
  })
})

test('公开 dev、build 与独立 TOML 的隐藏检查共同可见，提示只包含白名单任务', async () => {
  await withTempDirectory(async (cwd) => {
    const folder = join(cwd, 'private-scripts', 'mise')
    await mkdir(folder, { recursive: true })
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, 'mise.toml'), `[tasks]
dev = "echo private-launch"
build = "echo private-release"
[task_config]
includes = ["private-scripts/mise/tasks.toml", "./more.toml", "./more.toml"]`)
    const names = [
      'fmt',
      'lint',
      'fix',
      'test',
      'check',
      'check:changed',
      'fmt:api',
      'lint:api',
      'fix:api',
      'test:api',
      'check:api',
      'check:frontend',
      'test:contract',
      'test:integration',
      'test:e2e',
    ]
    const include = join(folder, 'tasks.toml')
    await writeFile(include, [...names, 'private-name'].map(name => `["${name}"]\nhide = true\nrun = "echo private-command"`).join('\n'))
    await writeFile(join(cwd, 'more.toml'), 'typecheck = "echo private-type"')
    const found = await findProjectTasks(folder)
    assert.equal(found.source, '../../mise.toml')
    assert.deepEqual(found.names.toSorted(), [...names, 'dev', 'build', 'typecheck'].toSorted())
    assert.deepEqual(found.hidden.toSorted(), names.toSorted())

    const sections = {}
    await projectTaskContext({ systemPromptOptions: { sections } }, { cwd, isProjectTrusted: () => true })
    const hint = sections.pi_init_project_tasks
    assert.match(hint, /mise tasks --hidden/)
    assert.match(hint, /声明了 dev、build、typecheck。/)
    assert.match(hint, /隐藏任务有 fmt、lint、fix、test、check、check:changed/)
    assert.match(hint, /check:changed.*预览/)
    assert.doesNotMatch(hint, /private-|more\.toml/)
    await unlink(include)
    assert.deepEqual((await findProjectTasks(cwd)).names.toSorted(), ['build', 'dev', 'typecheck'])
  })
})

test('包含路径只读取项目内的普通任务文件，跳过越界、嵌套仓库、符号链接、模板和超限内容', async () => {
  await withTempDirectory(async (root) => {
    const cwd = join(root, 'app')
    const nested = join(cwd, 'other')
    await mkdir(join(cwd, '.git'), { recursive: true })
    await mkdir(join(nested, '.git'), { recursive: true })
    const outside = join(root, 'outside.toml')
    const task = '[test]\nrun = "true"'
    await writeFile(outside, task)
    await writeFile(join(nested, 'nested.toml'), task)
    await writeFile(join(cwd, '{{env}}.toml'), task)
    await writeFile(join(cwd, 'large.toml'), task + '\n#' + 'x'.repeat(256 * 1024))
    await writeFile(join(cwd, 'broken.toml'), '[test')
    await writeFile(join(cwd, 'valid.toml'), '[lint]\nhide = true\nrun = "true"')
    await symlink(outside, join(cwd, 'link.toml'), 'file')
    await symlink(root, join(cwd, 'linked'), 'junction')
    const includes = [
      '../outside.toml',
      outside,
      'link.toml',
      'linked/outside.toml',
      'other/nested.toml',
      'large.toml',
      'broken.toml',
      '{{env}}.toml',
      'valid.toml',
    ]
    await writeFile(join(cwd, 'mise.toml'), `[task_config]\nincludes = ${JSON.stringify(includes)}`)
    assert.deepEqual(await findProjectTasks(cwd), { source: 'mise.toml', names: ['lint'], hidden: ['lint'] })
  })
})

test('任务扫描限制 includes 的数量与深度，不递归读取独立任务文件的配置', async () => {
  await withTempDirectory(async (cwd) => {
    const deep = 'a/b/c/d/e/f/g/h'
    await mkdir(join(cwd, deep), { recursive: true })
    await writeFile(join(cwd, deep, 'ignored.toml'), 'fix = "false"')
    await writeFile(join(cwd, 'first.toml'), '[task_config]\nincludes = ["ignored.toml"]\n[lint]\nrun="true"')
    await writeFile(join(cwd, 'ignored.toml'), 'test = "false"')
    const middle = Array.from({ length: 14 }, (_, i) => `${i}.toml`)
    const includes = ['first.toml', `${deep}/ignored.toml`, ...middle, 'ignored.toml']
    await writeFile(join(cwd, 'mise.toml'), `[task_config]\nincludes = ${JSON.stringify(includes)}`)
    assert.deepEqual((await findProjectTasks(cwd)).names, ['lint'])
  })
})

test('包含的文件任务目录只收集可执行的已知文件名，不跟随链接', async () => {
  await withTempDirectory(async (cwd) => {
    const folder = join(cwd, 'tools')
    await mkdir(folder)
    await writeFile(join(cwd, 'mise.toml'), '[task_config]\nincludes = ["tools"]\n[tasks.build]\nhide=true\nrun="true"')
    await writeFile(join(folder, 'fmt'), 'exit 1', { mode: 0o755 })
    await writeFile(join(folder, 'lint'), 'exit 1', { mode: 0o644 })
    await symlink(join(folder, 'fmt'), join(folder, 'test'), 'file')
    const found = await findProjectTasks(cwd)
    assert.deepEqual(found.names.toSorted(), ['build', 'fmt'])
    assert.deepEqual(found.hidden, ['build'])
  })
})

test('默认文件任务与根任务合并，显式 includes 替代默认目录', async () => {
  await withTempDirectory(async (cwd) => {
    const folder = join(cwd, '.mise', 'tasks')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'lint'), 'exit 1', { mode: 0o755 })
    const config = join(cwd, 'mise.toml')
    const base = '[tasks]\ndev = "true"\n'
    await writeFile(config, base)
    assert.deepEqual((await findProjectTasks(cwd)).names, ['dev', 'lint'])
    await writeFile(config, base + '[task_config]\nincludes = []')
    assert.deepEqual((await findProjectTasks(cwd)).names, ['dev'])
    await writeFile(config, '[task_config]\nincludes = []')
    assert.equal(await findProjectTasks(cwd), undefined)
    await writeFile(config, base + '[task_config]\nincludes = ["tasks.toml"]')
    await writeFile(join(cwd, 'tasks.toml'), '[fmt]\nhide = true\nrun = "true"')
    assert.deepEqual((await findProjectTasks(cwd)).names, ['dev', 'fmt'])
  })
})

test('不同 mise 配置布局按实际项目根定位独立任务文件', async () => {
  await withTempDirectory(async (cwd) => {
    const folder = join(cwd, '.config', 'mise')
    await mkdir(folder, { recursive: true })
    await writeFile(join(cwd, 'internal.toml'), 'fmt = "true"')
    await writeFile(join(folder, 'internal.toml'), 'lint = "true"')
    const config = '[task_config]\nincludes = ["internal.toml"]'
    await writeFile(join(folder, 'config.toml'), config)
    assert.deepEqual((await findProjectTasks(cwd)).names, ['fmt'])
    await unlink(join(folder, 'config.toml'))
    await writeFile(join(folder, 'mise.toml'), config)
    assert.deepEqual((await findProjectTasks(cwd)).names, ['lint'])
  })
})

test('同一 Pi 会话随 mise 任务配置增删更新提示，保留项目指令且不发送任务源码', async () => {
  await withTempDirectory(async (cwd) => {
    await writeFile(join(cwd, 'AGENTS.md'), '日常验证只运行相关测试。')
    const provider = fauxProvider()
    const settingsManager = SettingsManager.inMemory()
    settingsManager.setProjectTrusted(true)
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      extensionFactories: [(pi) => {
        pi.registerProvider(provider.provider)
        pi.on('before_agent_start', projectTaskContext)
      }],
    })
    await resourceLoader.reload()
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      model: provider.getModel(),
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager,
      resourceLoader,
      noTools: 'all',
    })
    try {
      const requests = []
      const reply = ({ messages }) => {
        requests.push(structuredClone(messages))
        return fauxAssistantMessage('收到')
      }
      provider.setResponses([reply, reply, reply])
      const config = join(cwd, 'mise.toml')
      await session.prompt('说明验证步骤')
      await writeFile(config, '[tasks.test]\nrun = "echo task-source-sentinel"\n')
      await session.prompt('更新验证步骤')
      await unlink(config)
      await session.prompt('重新确认验证步骤')

      assert.equal(requests.length, 3)
      const [before, added, removed] = requests.map(messages => getCurrentSystemMessage(messages).sections)
      assert.equal(before.pi_init_project_tasks, undefined)
      assert.match(added.pi_init_project_tasks, /mise run/)
      assert.equal(removed.pi_init_project_tasks, undefined)
      assert.match(before.project_context, /日常验证只运行相关测试/)
      assert.equal(added.project_context, before.project_context)
      assert.equal(removed.project_context, before.project_context)
      assert.doesNotMatch(JSON.stringify(requests), /task-source-sentinel/)
    }
    finally {
      session.dispose()
    }
  })
})
