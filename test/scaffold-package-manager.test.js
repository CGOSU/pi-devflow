import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { advancedInit, quickInit, runScaffold } from '../extensions/scaffold-runtime.ts'
import { createScaffold } from '../src/scaffold.ts'
import { withTempDirectory } from './support/temp-directory.js'

function scaffoldContext(directory) {
  return {
    cwd: directory,
    mode: 'rpc',
    hasUI: false,
    ui: { notify() {} },
    async reload() {},
  }
}

async function withProject({ manifest, locks = [] }, run) {
  await withTempDirectory(async (directory) => {
    const packageText = manifest === undefined ? undefined : JSON.stringify(manifest)
    if (packageText !== undefined)
      await writeFile(path.join(directory, 'package.json'), packageText)
    for (const lock of locks) await writeFile(path.join(directory, lock), 'existing lockfile\n')
    await run(directory)
    if (packageText !== undefined) {
      assert.equal(await readFile(path.join(directory, 'package.json'), 'utf8'), packageText)
    }
    for (const lock of locks) {
      assert.equal(await readFile(path.join(directory, lock), 'utf8'), 'existing lockfile\n')
    }
  })
}

async function generatedTestCommand(directory) {
  const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
  return agents.match(/^- 测试：`([^`]+)`/m)?.[1]
}

test('无包管理器约定时使用 pnpm 并区分测试与检查', async () => {
  const scripts = { test: 'node --test', check: 'verify', lint: 'eslint .' }
  await withProject({ manifest: { scripts } }, async (directory) => {
    await quickInit('.', scaffoldContext(directory))
    assert.equal(await generatedTestCommand(directory), 'pnpm test')
    const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
    assert.match(agents, /检查.*pnpm lint.*pnpm check/)
  })
})

test('现有锁文件优先于pnpm兜底且不被迁移', async (t) => {
  for (const [lock, manager] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm'],
  ]) {
    await t.test(lock, async () => {
      await withProject({ manifest: { scripts: { test: 'node --test' } }, locks: [lock] }, async (directory) => {
        await quickInit('.', scaffoldContext(directory))
        assert.equal(await generatedTestCommand(directory), `${manager} test`)
      })
    })
  }
})

test('仅有 npm check 或 lint 时保留检查入口，不标成测试', async (t) => {
  for (const script of ['check', 'lint']) {
    await t.test(script, async () => {
      await withProject({ manifest: { scripts: { [script]: 'node verify.js' } }, locks: ['package-lock.json'] }, async (directory) => {
        await quickInit('.', scaffoldContext(directory))
        assert.equal(await generatedTestCommand(directory), '待项目维护者补充。')
        const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
        assert.match(agents, new RegExp(`检查.*npm run ${script}`))
      })
    })
  }
})

test('有效packageManager声明优先，空白声明回退锁文件', async (t) => {
  for (const [declaration, locks, manager] of [
    ['npm@10.0.0', ['pnpm-lock.yaml', 'package-lock.json'], 'npm'],
    ['yarn@1.0.0', ['package-lock.json'], 'yarn'],
    ['', ['yarn.lock'], 'yarn'],
    ['   ', ['package-lock.json', 'npm-shrinkwrap.json'], 'npm'],
  ]) {
    await t.test(JSON.stringify(declaration), async () => {
      await withProject({ manifest: { packageManager: declaration, scripts: { test: 'node --test' } }, locks }, async (directory) => {
        await quickInit('.', scaffoldContext(directory))
        assert.equal(await generatedTestCommand(directory), `${manager} test`)
      })
    })
  }
})

test('无声明且锁文件对应多个管理器时不猜测试命令', async () => {
  await withProject({ manifest: { scripts: { test: 'node --test' } }, locks: ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] }, async (directory) => {
    await quickInit('.', scaffoldContext(directory))
    assert.equal(await generatedTestCommand(directory), '待项目维护者补充。')
  })
})

test('没有可识别的测试脚本时不编造测试命令', async (t) => {
  for (const manifest of [undefined, {}, { scripts: { build: 'node build.js' } }]) {
    await t.test(JSON.stringify(manifest) ?? 'no package.json', async () => {
      await withProject({ manifest }, async (directory) => {
        await quickInit('.', scaffoldContext(directory))
        assert.equal(await generatedTestCommand(directory), '待项目维护者补充。')
      })
    })
  }
})

test('底层脚手架与工具运行入口自动推断测试命令', async (t) => {
  for (const [entry, initialize] of [
    ['createScaffold', directory => createScaffold(directory)],
    ['runScaffold', directory => runScaffold(scaffoldContext(directory), '.', {}, 'conflicts')],
  ]) {
    await t.test(entry, async () => {
      await withProject({ manifest: { scripts: { test: 'node --test' } } }, async (directory) => {
        const result = await initialize(directory)
        assert.equal(result.ok, true, result.message)
        assert.equal(await generatedTestCommand(directory), 'pnpm test')
      })
    })
  }
})

test('显式命令优先且显式留空不重新推断', async (t) => {
  for (const [testCommand, expected] of [
    ['custom verify', 'custom verify'],
    ['', '待项目维护者补充。'],
  ]) {
    await t.test(JSON.stringify(testCommand), async () => {
      await withProject({ manifest: { scripts: { test: 'node --test' } } }, async (directory) => {
        await writeFile(path.join(directory, 'mise.toml'), '[tasks]\ntest = "npm test"')
        await createScaffold(directory, { testCommand })
        assert.equal(await generatedTestCommand(directory), expected)
      })
    })
  }
})

test('已声明的 mise 测试和检查优先于包脚本，不复制任务源码', async () => {
  await withProject({ manifest: { scripts: { test: 'node --test' } }, locks: ['package-lock.json'] }, async (directory) => {
    await writeFile(path.join(directory, 'mise.toml'), '[tasks]\ntest = "private-source"\ncheck = "npm test"')
    await createScaffold(directory, { language: 'en' })
    const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
    assert.match(agents, /Test: `mise run test`/)
    assert.match(agents, /Checks.*`mise run check`/)
    assert.doesNotMatch(agents, /private-source/)
  })
})

test('脚手架区分日常命令和隐藏的 AI 工程任务，保留明确留空的测试选择', async () => {
  const scripts = { dev: 'private-entry', lint: 'private-lint', test: 'private-test', typecheck: 'tsc' }
  await withProject({ manifest: { scripts, packageManager: 'npm@10' } }, async (directory) => {
    await writeFile(path.join(directory, 'mise.toml'), [
      '[task_config]',
      'includes = ["internal.toml"]',
      '[tasks]',
      'dev = "private-dev"',
      'build = "private-build"',
    ].join('\n'))
    const tasks = ['fmt', 'lint', 'fix', 'test', 'check:changed', 'check']
    await writeFile(path.join(directory, 'internal.toml'), tasks.map(name =>
      `["${name}"]\nhide = true\nrun = "private-script"\n`).join('\n'))
    await createScaffold(directory, { testCommand: '' })
    const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
    const [daily, checks] = agents.split('### AI 验证')
    assert.match(daily, /日常.*`mise run dev`.*`mise run build`/)
    assert.doesNotMatch(daily, /mise run (fmt|lint|fix|test|check)/)
    assert.match(checks, /格式化.*`mise run fmt`.*`mise run fix`/)
    assert.match(checks, /检查.*`mise run lint`.*`npm run typecheck`.*`mise run check:changed`.*`mise run check`/)
    assert.doesNotMatch(agents, /private-|internal\.toml|npm run dev|npm run lint|npm test|mise run test/)
    assert.equal(await generatedTestCommand(directory), '待项目维护者补充。')
  })
})

test('仅列可用日常命令，显式隐藏时不改推同名包命令', async () => {
  const manifest = { scripts: { dev: 'private-dev', build: 'private-build' } }
  await withProject({ manifest, locks: ['package-lock.json'] }, async (directory) => {
    await writeFile(path.join(directory, 'mise.toml'), '[tasks.dev]\nhide = true\nrun = "private-entry"')
    await createScaffold(directory, { language: 'en', testCommand: 'custom verify' })
    const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
    assert.match(agents, /Daily.*`npm run build`/)
    assert.doesNotMatch(agents, /private-|run dev|run (fmt|fix|check|lint)/)
    assert.match(agents, /### AI verification[\s\S]*Test: `custom verify`/)
  })
})

test('快速初始化只有隐藏测试的项目时省略其余命令行', async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(path.join(directory, 'mise.toml'), '[task_config]\nincludes = ["internal.toml"]')
    await writeFile(path.join(directory, 'internal.toml'), '[test]\nhide = true\nrun = "private-test"')
    await quickInit('.', scaffoldContext(directory))
    assert.equal(await generatedTestCommand(directory), 'mise run test')
    const agents = await readFile(path.join(directory, 'AGENTS.md'), 'utf8')
    assert.doesNotMatch(agents, /日常使用|格式化与修复|检查入口|run (dev|build)|private-test/)
  })
})

test('只有 mise 文件任务线索时不猜测试命令', async () => {
  await withTempDirectory(async (directory) => {
    const tasks = path.join(directory, 'mise-tasks')
    await mkdir(tasks)
    await writeFile(path.join(tasks, 'verify'), 'exit 1')
    await quickInit('.', scaffoldContext(directory))
    assert.equal(await generatedTestCommand(directory), '待项目维护者补充。')
  })
})

test('高级初始化保留用户命令和明确留空的选择', async () => {
  for (const command of ['pnpm run verify -- --focused', '']) {
    await withProject({ manifest: { packageManager: 'npm@10.0.0', scripts: { test: 'node --test' } } }, async (directory) => {
      const ctx = scaffoldContext(directory)
      ctx.hasUI = true
      ctx.ui.input = async title => title === '测试命令（可留空）' ? command : 'Example'
      ctx.ui.select = async (_title, items) => items[0]
      ctx.ui.confirm = async () => true
      await advancedInit('.', ctx)
      assert.equal(await generatedTestCommand(directory), command || '待项目维护者补充。')
    })
  }
})
