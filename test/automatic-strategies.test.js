import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AgentSession, ExtensionRunner } from '@earendil-works/pi-coding-agent'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { createRoleRuntime } from '../extensions/role/role-runtime.ts'
import { createExtensionRuntimeState } from '../extensions/runtime-state.ts'
import { createExtensionHarness, emitExtensionEvent } from './support/extension-harness.js'
import { withTempDirectory } from './support/temp-directory.js'

const mappedModel = { provider: 'test', id: 'reviewer', reasoning: true }
const fixedModel = { provider: 'test', id: 'fixed', reasoning: true }
const fixed = {
  provider: fixedModel.provider,
  model: fixedModel.id,
  initialThinkingLevel: 'medium',
  minThinkingLevel: 'low',
  maxThinkingLevel: 'high',
  customFixed: { retained: true },
}
const roleModels = {
  reviewer: { provider: mappedModel.provider, model: mappedModel.id, thinkingLevel: 'high', customRole: 'retained' },
}

function runtimeFor(cwd) {
  const state = createExtensionRuntimeState()
  let thinking = 'low'
  const ctx = {
    cwd,
    model: mappedModel,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'strategies', getBranch: () => [] },
    modelRegistry: {
      find(provider, id) {
        return [mappedModel, fixedModel].find(model => model.provider === provider && model.id === id)
      },
      async getApiKeyAndHeaders() {
        return { ok: true }
      },
    },
    ui: { notify() { } },
  }
  const pi = {
    on() { },
    appendEntry() { },
    getThinkingLevel: () => thinking,
    setThinkingLevel(level) {
      thinking = level
    },
    async setModel(model) {
      ctx.model = model
      return true
    },
  }
  const runtime = createRoleRuntime(pi, state, {
    activityStatus: { setRole() { } },
    getWorkflowState: () => state.workflowState,
    acknowledgeRoleRecovery() {
      state.roleRecoveryPending = false
    },
  })
  return { state, ctx, pi, runtime }
}

async function writeConfig(cwd, config) {
  await mkdir(join(cwd, '.pi'), { recursive: true })
  const path = join(cwd, '.pi', 'role-models.json')
  const original = `${JSON.stringify(config, null, 2)}\n`
  await writeFile(path, original)
  return { path, original }
}

test('旧 confirm/manual 配置加载、保存与 reload 都不提升授权，显式启用后才迁移', async () => {
  for (const mode of ['confirm', 'manual']) {
    await withTempDirectory(async (cwd) => {
      const { path, original } = await writeConfig(cwd, {
        schemaVersion: 2,
        mode,
        modelStrategy: 'roles',
        autoModel: fixed,
        roleModels,
        custom: { retained: true },
      })
      const f = runtimeFor(cwd)
      assert.equal((await f.runtime.readSessionRoleConfig(f.ctx)).requiresAutomaticMigration, true)
      await assert.rejects(f.runtime.automaticRole('reviewer', f.ctx), error => error.code === 'AUTOMATIC_MIGRATION_REQUIRED')
      assert.equal((await f.runtime.saveRoleConfig(f.ctx)).ok, false)
      assert.equal(await readFile(path, 'utf8'), original)
      const reloaded = runtimeFor(cwd)
      await assert.rejects(reloaded.runtime.automaticRole('reviewer', reloaded.ctx), error => error.code === 'AUTOMATIC_MIGRATION_REQUIRED')
      assert.equal(await readFile(path, 'utf8'), original)
      await f.runtime.enableAutomaticSwitching(f.ctx)
      assert.equal(await readFile(path, 'utf8'), original)
      assert.equal((await f.runtime.automaticRole('reviewer', f.ctx)).result.model, mappedModel.id)
      assert.equal((await f.runtime.saveRoleConfig(f.ctx)).ok, true)
      const saved = JSON.parse(await readFile(path, 'utf8'))
      assert.equal(saved.schemaVersion, 3)
      assert.equal('mode' in saved, false)
      assert.equal('requiresAutomaticMigration' in saved, false)
      assert.deepEqual(saved.roleModels, roleModels)
      assert.equal('autoModel' in saved, false)
      assert.equal('modelStrategy' in saved, false)
      assert.deepEqual(saved.custom, { retained: true })
      const migrated = runtimeFor(cwd)
      assert.equal((await migrated.runtime.automaticRole('reviewer', migrated.ctx)).result.model, mappedModel.id)
    })
  }
})

test('旧 Auto 配置按实际使用的模型转换，只有显式保存才写入角色映射', async () => {
  await withTempDirectory(async (cwd) => {
    const { path, original } = await writeConfig(cwd, {
      schemaVersion: 3,
      modelStrategy: 'auto',
      autoModel: fixed,
      roleModels,
      workflowMode: 'auto',
    })
    const f = runtimeFor(cwd)
    const levels = { 'architect': 'high', 'developer-test': 'medium', 'reviewer': 'medium', 'docs-commit': 'low' }
    for (const [role, thinkingLevel] of Object.entries(levels)) {
      const { result } = await f.runtime.automaticRole(role, f.ctx)
      assert.deepEqual(result, { role, provider: fixed.provider, model: fixed.model, thinkingLevel })
    }
    assert.equal(await readFile(path, 'utf8'), original)
    assert.equal((await f.runtime.saveRoleConfig(f.ctx)).ok, true)
    const saved = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(saved.workflowMode, 'auto')
    assert.equal('autoModel' in saved, false)
    assert.equal('modelStrategy' in saved, false)
    assert.equal(saved.roleModels.reviewer.customRole, 'retained')
    for (const [role, thinkingLevel] of Object.entries(levels)) {
      assert.equal(saved.roleModels[role].model, fixed.model)
      assert.equal(saved.roleModels[role].thinkingLevel, thinkingLevel)
    }
  })
})

test('switch_role 只接收角色，旧调档参数不再触发切角或记录评估', async () => {
  await withTempDirectory(async (cwd) => {
    await writeConfig(cwd, { schemaVersion: 3, roleModels })
    const h = createExtensionHarness([], { cwd, trusted: true, model: mappedModel, availableModels: [mappedModel], thinkingLevel: 'low' })
    await emitExtensionEvent(h, 'session_start')
    const tool = h.tools.find(item => item.name === 'switch_role')
    assert.deepEqual(Object.keys(tool.parameters.properties), ['role'])
    assert.equal(tool.parameters.additionalProperties, false)
    for (const extra of [{ thinkingLevel: 'medium' }, { reason: 'raise' }, { taskBoundary: true }]) {
      const result = await tool.execute('old', { role: 'reviewer', ...extra }, undefined, undefined, h.context)
      assert.equal(result.details.code, 'ROLE_SWITCH_ARGUMENTS_INVALID')
      assert.equal(h.getThinkingLevel(), 'low')
    }
    const valid = await tool.execute('new', { role: 'reviewer' }, undefined, undefined, h.context)
    assert.equal(valid.details.thinkingLevel, 'high')
    const event = { messageType: 'user', prompt: 'Continue', systemPromptOptions: { sections: {} } }
    await emitExtensionEvent(h, 'before_agent_start', event)
    assert.equal('pi_init_auto_model' in event.systemPromptOptions.sections, false)
    assert.equal('pi_init_model_strategy' in event.systemPromptOptions.sections, false)
    assert.equal(h.entries.some(entry => entry.type.includes('auto-model')), false)
    await emitExtensionEvent(h, 'session_shutdown')
  })
})

test('Pi SDK 手动调档后保留职责，下一轮不覆盖用户选择', async () => {
  await withTempDirectory(async (cwd) => {
    await writeConfig(cwd, { schemaVersion: 3, roleModels })
    const h = createExtensionHarness([], { cwd, trusted: true, model: mappedModel, availableModels: [mappedModel], thinkingLevel: 'high' })
    const runner = new ExtensionRunner([{ path: 'devflow', handlers: h.handlers }], {}, cwd, h.context.sessionManager, {})
    runner.createContext = () => h.context
    await emitExtensionEvent(h, 'session_start')
    const host = {
      agent: { state: { get thinkingLevel() {
        return h.getThinkingLevel()
      }, set thinkingLevel(level) {
        h.setThinkingLevel(level)
      } } },
      getAvailableThinkingLevels: () => getSupportedThinkingLevels(mappedModel),
      sessionManager: { appendThinkingLevelChange() {} },
      _emit() {},
      _extensionRunner: runner,
    }
    AgentSession.prototype.setThinkingLevel.call(host, 'low')
    await runner.emit({ type: 'input', text: 'Continue', source: 'interactive' })
    const event = { messageType: 'user', prompt: 'Continue', systemPromptOptions: { sections: {} } }
    await emitExtensionEvent(h, 'before_agent_start', event)
    assert.match(event.systemPromptOptions.sections.pi_init_runtime, /当前职责：reviewer/)
    assert.equal(h.getThinkingLevel(), 'low')
    await emitExtensionEvent(h, 'session_shutdown')
  })
})

test('显式映射在同模型和跨模型应用前拒绝旧档位及能力空档', async () => {
  for (const current of [mappedModel, fixedModel]) {
    for (const capabilities of [{ reasoning: false }, { thinkingLevelMap: { high: null, xhigh: 'xhigh' } }]) {
      await withTempDirectory(async (cwd) => {
        await writeConfig(cwd, { schemaVersion: 3, roleModels })
        const f = runtimeFor(cwd)
        f.ctx.model = current
        f.ctx.modelRegistry.find = () => ({ ...mappedModel, ...capabilities })
        f.ctx.modelRegistry.getApiKeyAndHeaders = f.pi.setModel = f.pi.setThinkingLevel = () => assert.fail('预检失败不应认证或修改宿主')
        await assert.rejects(f.runtime.automaticRole('reviewer', f.ctx), /test\/reviewer.*不支持.*high/)
        assert.equal(f.state.activeRole, undefined)
      })
    }
  }
})

test('角色应用等待凭据时停止、取消或宿主手动操作优先，不确认旧请求', async () => {
  for (const interruption of ['stop', 'abort', 'thinking', 'model']) {
    await withTempDirectory(async (cwd) => {
      await writeConfig(cwd, { schemaVersion: 3, roleModels })
      const f = runtimeFor(cwd)
      const controller = new AbortController()
      f.ctx.modelRegistry.getApiKeyAndHeaders = async () => {
        if (interruption === 'stop')
          f.state.userStopRequested = true
        if (interruption === 'abort')
          controller.abort()
        if (interruption === 'thinking')
          f.pi.setThinkingLevel('medium')
        if (interruption === 'model')
          f.ctx.model = fixedModel
        return { ok: true }
      }
      await assert.rejects(f.runtime.automaticRole('reviewer', f.ctx, controller.signal), error =>
        error.code === (['stop', 'abort'].includes(interruption) ? 'ROLE_EXECUTION_PROTECTED' : 'ROLE_CONTEXT_CHANGED'))
      assert.equal(f.pi.getThinkingLevel(), interruption === 'thinking' ? 'medium' : 'low')
      assert.equal(f.ctx.model.id, interruption === 'model' ? fixedModel.id : mappedModel.id)
      assert.equal(f.state.activeRole, undefined)
    })
  }
})

test('跨模型返回成功却未生效时不改旧模型强度', async () => {
  await withTempDirectory(async (cwd) => {
    await writeConfig(cwd, { schemaVersion: 3, roleModels })
    const f = runtimeFor(cwd)
    f.ctx.model = fixedModel
    f.pi.setModel = async () => true
    await assert.rejects(f.runtime.automaticRole('reviewer', f.ctx), { code: 'ROLE_MODEL_NOT_APPLIED' })
    assert.equal(f.pi.getThinkingLevel(), 'low')
    assert.equal(f.state.activeRole, undefined)
  })
})

test('宿主未实际应用角色强度时不误报职责切换成功', async () => {
  await withTempDirectory(async (cwd) => {
    await writeConfig(cwd, { schemaVersion: 3, roleModels })
    const f = runtimeFor(cwd)
    f.pi.setThinkingLevel = () => { }
    await assert.rejects(f.runtime.automaticRole('reviewer', f.ctx), /未.*生效/)
    assert.equal(f.state.activeRole, undefined)
    assert.equal(f.pi.getThinkingLevel(), 'low')
  })
})

test('模式命令已退役且不能被旧命令重新启用，项目加载不改写文件', async () => {
  await withTempDirectory(async (cwd) => {
    const { path, original } = await writeConfig(cwd, { schemaVersion: 3, roleModels })
    const harness = createExtensionHarness([], { cwd, trusted: true, model: mappedModel, availableModels: [mappedModel] })
    await emitExtensionEvent(harness, 'session_start')
    const command = harness.commands.get('devflow')
    assert.equal(command.getArgumentCompletions('mo'), null)
    assert.equal(command.getArgumentCompletions('mode '), null)
    await command.handler('mode manual', harness.context)
    assert.equal(harness.notifications.at(-1).level, 'error')
    const result = await harness.tools.find(tool => tool.name === 'switch_role').execute(
      'automatic',
      { role: 'reviewer' },
      undefined,
      undefined,
      harness.context,
    )
    assert.equal(result.details.model, mappedModel.id)
    assert.equal('mode' in result.details, false)
    assert.equal(await readFile(path, 'utf8'), original)
  })
})
