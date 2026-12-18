import assert from 'node:assert/strict'
import test from 'node:test'
import { findMatchingRole, mergeRoleConfigData, resolveRoleConfig, resolveRoleModel, unwrapRoleResult, validateAutomaticSwitching } from '../src/roles.ts'

const autoModel = {
  provider: ' test ',
  model: ' fixed ',
  initialThinkingLevel: 'medium',
  minThinkingLevel: 'low',
  maxThinkingLevel: 'max',
}
const old = { provider: 'other', model: 'inactive', thinkingLevel: 'high', description: 'Retain this' }
const fixed = { provider: 'test', model: 'fixed' }

test('旧固定模型先转换顶层映射再应用暂存修改，保存时保留角色说明', () => {
  const config = { schemaVersion: 2, modelStrategy: 'auto', autoModel, architect: old, reviewer: old, custom: true }
  const original = structuredClone(config)
  const resolved = unwrapRoleResult(resolveRoleConfig(config))
  assert.deepEqual(resolved.roleModels.reviewer, { ...fixed, thinkingLevel: 'medium' })
  assert.equal('modelStrategy' in resolved || 'autoModel' in resolved, false)
  assert.deepEqual(unwrapRoleResult(resolveRoleModel(config, 'architect')), resolved.roleModels.architect)
  assert.equal(findMatchingRole(config, { provider: 'test', id: 'fixed' }, 'low'), 'docs-commit')
  assert.equal(resolveRoleModel(config, 'unconfigured').code, 'ROLE_NOT_ENABLED')

  const edited = unwrapRoleResult(resolveRoleConfig(config, { roleModels: { reviewer: { thinkingLevel: 'high' } } }))
  const saved = mergeRoleConfigData(config, edited)
  assert.equal('reviewer' in saved || 'architect' in saved, false)
  assert.deepEqual(saved.roleModels.reviewer, { ...old, ...fixed })
  assert.deepEqual(saved.roleModels.architect, { ...old, ...fixed, thinkingLevel: 'max' })
  assert.equal(saved.custom, true)
  assert.equal('modelStrategy' in saved || 'autoModel' in saved, false)
  assert.deepEqual(unwrapRoleResult(resolveRoleConfig(saved)), edited)
  assert.deepEqual(config, original)
})

test('兼容旧模型配置时忽略未启用的固定模型，保留旧限制和工作流模式', () => {
  for (const mode of ['manual', 'confirm']) {
    const config = { mode, workflowEnabled: false, modelStrategy: 'roles', autoModel: { model: '' }, reviewer: old }
    const resolved = unwrapRoleResult(resolveRoleConfig(config, {}))
    assert.equal(resolved.roleModels.reviewer.model, old.model)
    assert.equal(resolved.workflowMode, 'off')
    assert.equal(validateAutomaticSwitching(resolved).code, 'AUTOMATIC_MIGRATION_REQUIRED')
    const migrated = unwrapRoleResult(resolveRoleConfig({ mode, modelStrategy: 'auto', autoModel }, {}))
    assert.deepEqual(migrated.roleModels.architect, { ...fixed, thinkingLevel: 'max' })
    assert.equal(validateAutomaticSwitching(migrated).code, 'AUTOMATIC_MIGRATION_REQUIRED')
  }
})

test('旧固定模型缺失或无效时不回退到休眠映射', () => {
  assert.equal(resolveRoleConfig({ modelStrategy: 'unknown' }, {}).code, 'MODEL_STRATEGY_INVALID')
  for (const value of [
    undefined,
    null,
    { ...autoModel, provider: '' },
    { ...autoModel, model: ' ' },
    { ...autoModel, maxThinkingLevel: 'invalid' },
    { ...autoModel, minThinkingLevel: 'high' },
  ]) {
    const config = { modelStrategy: 'auto', autoModel: value, roleModels: { architect: old } }
    assert.equal(resolveRoleConfig(config, {}).ok, false)
    assert.equal(resolveRoleModel(config, 'architect').ok, false)
  }
})
