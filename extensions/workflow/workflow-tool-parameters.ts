import { StringEnum } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { ROLE_ID_PATTERN } from '../../src/roles.ts'
import { TASK_MEMORY_LIMITS } from '../../src/task-memory-protocol.ts'
import { DELIVERY_LIMITS } from '../../src/workflow-delivery-record.ts'
import { WORKFLOW_RECOMMENDED_TASKS, WORKFLOW_VERIFICATION_STATUSES } from '../../src/workflow-protocol.ts'

const workflowTaskRoleSchema = Type.String({
  pattern: ROLE_ID_PATTERN.source,
  description: '默认 developer-test，限小写字母、数字和单连字符',
})
const workflowTaskSchema = Type.Object({
  id: Type.String({ description: '唯一任务 ID，小写字母、数字、点、下划线或连字符' }),
  task: Type.String({ description: '独立交付物与非目标，由执行者闭环，勿按读写测试拆分' }),
  files: Type.Array(Type.String(), {
    minItems: 1,
    description: '定位用。可补直接关联文件，须遵守隔离、权限、目标、验收和公共契约',
  }),
  acceptanceCriteria: Type.Array(Type.String(), {
    minItems: 1,
    description: '区分当前必需和后置验收。按风险实际验证，真机或全链路按需。复用有效结果，不降标',
  }),
  role: Type.Optional(workflowTaskRoleSchema),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: '必须先完成的任务 ID' })),
  goalId: Type.Optional(Type.String({ description: '已有目标 ID，仅分组' })),
  priority: Type.Optional(Type.Integer({ minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER, description: '依赖满足后按降序调度，同值保持原序' })),
})
export const taskWorkflowParameters = Type.Object({
  action: StringEnum(['plan', 'status', 'checkpoint', 'complete', 'block', 'replan', 'resume', 'retry', 'cancel', 'cancel-all', 'request-replan', 'request-goal'] as const, { description: '扁平工作流，不支持嵌套、正式取证或契约澄清' }),
  orchestration: Type.Optional(StringEnum(['required'] as const, { description: '仅 plan。auto 下 1–2 项需持久调度或恢复时用 required。无授权效力，off 禁用' })),
  detail: Type.Optional(StringEnum(['summary', 'full', 'sources'] as const, { description: 'status 默认 summary 查进度、遗留、阻塞和下一步。执行中 sources 查本任务来源与 revision。full 查完整规划、历史、身份和记忆' })),
  checkpoint: Type.Optional(Type.Object({
    step: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.stepLength }),
    accomplished: Type.Array(Type.Object({ summary: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), evidenceIds: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }), { minItems: 1, maxItems: TASK_MEMORY_LIMITS.evidencePerAccomplishment, description: '复用本任务已知真实来源。缺失时用 status(detail=sources) 取 observations[].id 并核对 outcome，禁用 toolCallId、messageEntryId 或归档 ID 替代' }) }), { maxItems: TASK_MEMORY_LIMITS.accomplishments, description: '每项须有真实来源，无成果传 []，勿为此重跑工具' }),
    remaining: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.remaining }),
    blockers: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.blockers }),
    nextStep: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }),
  }, { description: '记差异、理由、位置及 evidenceIds，可回查的代码不贴全文' })),
  expectedMemoryRevision: Type.Optional(Type.Integer({ minimum: 0, description: 'checkpoint 必填。复用当前 revision 或缺字段提示值，缺失查 sources。过期时先用 full 核对最新 checkpoint 并合并进展，勿只换数字覆盖' })),
  memoryFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.files, description: '项目相对路径，哈希仅覆盖声明文件' })),
  evidenceIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }), { maxItems: TASK_MEMORY_LIMITS.evidencePerRequest, description: 'status 取本任务或直接依赖声明的原文。complete 仅用本任务成功来源。历史不证明当前验收' })),
  parentGoalId: Type.Optional(Type.String({ description: '目标 ID，仅分组' })),
  summary: Type.Optional(Type.String({ description: '规划摘要或修正方向' })),
  constraints: Type.Optional(Type.Array(Type.String(), { description: '共同约束。replan 省略继承，传值替换，明确全撤才传 []。插入时仅约束新目标。单项限制写 task，验收写 acceptanceCriteria' })),
  revisionId: Type.Optional(Type.String()),
  retainTaskIds: Type.Optional(Type.Array(Type.String(), { description: 'replan 原样保留的 pending ID，已完成项自动保留' })),
  tasks: Type.Optional(Type.Array(workflowTaskSchema, { minItems: 0, description: '依赖优先，建议至多 ' + WORKFLOW_RECOMMENDED_TASKS + ' 项。replan 仅列新增、替换项，用新 ID 并更新依赖' })),
  reviewRequired: Type.Optional(Type.Boolean({ description: 'plan 或普通 replan。仅用户要求先审后做时设 true，false 不能撤销待审' })),
  taskId: Type.Optional(Type.String()),
  workflowId: Type.Optional(Type.String()),
  planVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  sessionId: Type.Optional(Type.String()),
  recoveryGeneration: Type.Optional(Type.Integer({ minimum: 0 })),
  attemptId: Type.Optional(Type.String()),
  handoffId: Type.Optional(Type.String()),
  confirmUnknownOutcome: Type.Optional(Type.Boolean({ description: '模型布尔值不构成未知结果重放授权，必须由用户命令或面板确认' })),
  completionSummary: Type.Optional(Type.String({ description: '实际交付、关键位置、行为变化及编辑记录外的结果' })),
  implementationRationale: Type.Optional(Type.String({ description: '关键决定、原因和适用条件' })),
  receipts: Type.Optional(Type.Array(Type.Object({
    summary: Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }),
    evidenceId: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }),
  }, { additionalProperties: false }), { maxItems: DELIVERY_LIMITS.receipts, description: '脱敏单行摘要和本任务成功来源 ID，与 evidenceIds 合计至多 8 项。仅限允许直接依赖查原文的来源，禁贴日志、密钥或签名链接' })),
  followUps: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }), { maxItems: DELIVERY_LIMITS.followUps, description: '非验证待办，每行一项。未过或未跑写 verification，未满足必需验收用 block' })),
  resolutions: Type.Optional(Type.Array(Type.Object({
    issueId: Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }),
    verificationIndex: Type.Integer({ minimum: 1 }),
    evidenceId: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }),
  }, { additionalProperties: false }), { maxItems: DELIVERY_LIMITS.resolutions, description: '仅结清已核实的直接依赖事项。照抄 issueId，附本次通过项序号（从 1 起）及 evidenceIds 或 receipts 中本次尝试的成功来源，写清核对结果' })),
  verification: Type.Optional(Type.Array(Type.Object({
    check: Type.String({ minLength: 1, description: '可识别的实际检查项或完整验证命令' }),
    status: StringEnum(WORKFLOW_VERIFICATION_STATUSES),
    details: Type.String({ minLength: 1, description: '真实结果、失败原因或未执行原因；不得用说明文字覆盖 status' }),
  }, { additionalProperties: false }), { minItems: 1, description: 'complete 必填。后置人工或系统验收可标为未执行，允许如实记录未通过项。' })),
  outcomeUnknown: Type.Optional(Type.Boolean({ description: 'block 时已执行的操作或副作用结果未知才设 true。未验收不算，不授权解除保护或重试' })),
  reason: Type.Optional(Type.String({ description: 'block 首行写问题、解阻动作或原因。证据另起一行以“依据：”开头，仅详情可见。省略流水和恢复命令' })),
})
