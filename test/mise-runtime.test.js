import assert from 'node:assert/strict'
import { lstat, mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fauxAssistantMessage, fauxProvider, getCurrentSystemMessage } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { projectTaskContext } from '../extensions/project-task-context.ts'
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
