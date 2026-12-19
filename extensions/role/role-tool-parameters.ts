import { StringEnum } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { ROLE_CONFIG_SCHEMA_VERSION, ROLE_ID_PATTERN, THINKING_LEVELS, WORKFLOW_MODES } from '../../src/roles.ts'

const roleModelSchema = Type.Object({
  provider: Type.String({ description: '模型提供商 ID' }),
  model: Type.String({ description: '模型 ID' }),
  thinkingLevel: StringEnum(THINKING_LEVELS, {
    description: 'Pi 推理强度',
  }),
})

const roleModelsMapSchema = Type.Record(
  Type.String({
    pattern: ROLE_ID_PATTERN.source,
    description: '角色 ID：小写字母、数字和单连字符',
  }),
  roleModelSchema,
  { description: '项目启用的角色及其模型映射' },
)

export const roleModelsSchema = Type.Object({
  schemaVersion: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: ROLE_CONFIG_SCHEMA_VERSION,
    description: '角色模型配置版本',
  })),
  workflowMode: Type.Optional(StringEnum(WORKFLOW_MODES, {
    description: '任务工作流策略：off、on 或 auto（auto 在不超过 2 个任务时跳过编排）',
  })),
  workflowEnabled: Type.Optional(Type.Boolean({
    description: '兼容旧配置；未设置 workflowMode 时 true 映射 on、false 映射 off',
  })),
  roleModels: Type.Optional(roleModelsMapSchema),
}, { additionalProperties: true })

const roleNameSchema = Type.String({
  pattern: ROLE_ID_PATTERN.source,
  description: '要切换的角色 ID；必须是小写字母、数字和单连字符',
})

export const switchRoleParameters = Type.Object({
  role: roleNameSchema,
}, { additionalProperties: false })
