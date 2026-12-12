import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ThinkingLevel } from '../../src/role-types.ts'

export function isSameModel(ctx: ExtensionContext, target?: { provider: string, model: string }) {
  return Boolean(target && ctx.model?.provider === target.provider && ctx.model?.id === target.model)
}

export function requireSupportedLevel(model: Parameters<typeof getSupportedThinkingLevels>[0], level: ThinkingLevel) {
  const levels = getSupportedThinkingLevels(model)
  if (!levels.includes(level)) {
    throw Object.assign(new Error(`模型 ${model.provider}/${model.id} 不支持推理强度 ${level}；可用档位：${levels.join('、')}，请在 /devflow config 中修改`), {
      code: 'ROLE_MODEL_LEVEL_UNSUPPORTED',
    })
  }
}
