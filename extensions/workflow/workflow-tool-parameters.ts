import { StringEnum } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { ROLE_ID_PATTERN } from '../../src/roles.ts'
import { TASK_MEMORY_LIMITS } from '../../src/task-memory-protocol.ts'
import { DELIVERY_LIMITS } from '../../src/workflow-delivery-record.ts'
import { WORKFLOW_RECOMMENDED_TASKS, WORKFLOW_VERIFICATION_STATUSES } from '../../src/workflow-protocol.ts'

const workflowTaskRoleSchema = Type.String({
  pattern: ROLE_ID_PATTERN.source,
  description: '任务执行角色 ID；必须是小写字母、数字和单连字符，默认使用 developer-test',
})
const workflowTaskSchema = Type.Object({
  id: Type.String({ description: '唯一任务 ID，小写字母、数字、点、下划线或连字符' }),
  task: Type.String({ description: '一个可独立验收的交付物及非目标；不按读取/修改/测试机械拆任务，执行者在范围内自主闭环' }),
  files: Type.Array(Type.String(), {
    minItems: 1,
    description: '任务定位与预估涉及的文件或目录；目标、验收和公共契约不变时可补必要直接关联文件，无需仅因此重规划。明确的禁止、隔离与权限边界仍须遵守',
  }),
  acceptanceCriteria: Type.Array(Type.String(), {
    minItems: 1,
    description: '当前交付物与按风险选择的验证；区分当前验收和后续系统/人工验收，真实指实际执行，不默认真机或全链路。已有必需验收不得自行降级，来源未变时复用有效结果',
  }),
  role: Type.Optional(workflowTaskRoleSchema),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: '必须先完成的任务 ID' })),
  goalId: Type.Optional(Type.String({ description: '已有目标归属，仅影响分组展示，不建立父子执行栈' })),
  priority: Type.Optional(Type.Integer({ minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER, description: '同一队列中依赖已满足任务的优先级；越大越优先，相同保持顺序' })),
})
export const taskWorkflowParameters = Type.Object({
  action: StringEnum(['plan', 'status', 'checkpoint', 'complete', 'block', 'replan', 'resume', 'retry', 'cancel', 'cancel-all', 'request-replan', 'request-goal'] as const, { description: '扁平任务工作流动作；不提供正式取证、契约澄清或嵌套执行协议' }),
  orchestration: Type.Optional(StringEnum(['required'] as const, { description: '仅plan：需要持久检查点、恢复或职责调度时设为required，使auto下的一至两项计划也进入工作流；省略沿用原数量策略，off仍拒绝规划，不授予恢复或执行权限' })),
  detail: Type.Optional(StringEnum(['summary', 'full'] as const, { description: 'status默认summary返回当前进度、遗留分类计数、阻塞与下一步；full按需查看完整规划、任务历史、身份和任务记忆' })),
  checkpoint: Type.Optional(Type.Object({
    step: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.stepLength }),
    accomplished: Type.Array(Type.Object({ summary: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), evidenceIds: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }), { minItems: 1, maxItems: TASK_MEMORY_LIMITS.evidencePerAccomplishment, description: '本任务真实工具结果的来源ID；缺少已知有效ID时按需一次status(detail=full)，取任务记忆observations[].id并核对outcome，不用toolCallId、messageEntryId或外部观测归档ID替代；已有可核验来源可复用' }) }), { maxItems: TASK_MEMORY_LIMITS.accomplishments, description: '每项成果至少引用一个真实来源；没有成果条目时可传[]，不为凑来源执行额外工具' }),
    remaining: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.remaining }),
    blockers: Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.blockers }),
    nextStep: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }),
  }, { description: '说明关键差异、理由和代码位置，保留 evidenceIds。省略可回查的源码和补丁，无法恢复时只留必要片段。' })),
  expectedMemoryRevision: Type.Optional(Type.Integer({ minimum: 0, description: 'checkpoint必填；复用已知当前任务记忆revision或缺失字段错误给出的值。确需读取时一次status(detail=full)取得revision；版本陈旧须先核对最新checkpoint并合并有效进展，不只换数字覆盖' })),
  memoryFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.textLength }), { maxItems: TASK_MEMORY_LIMITS.files, description: 'checkpoint声明的项目相对文件；内容hash不证明完整验证依赖' })),
  evidenceIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }), { maxItems: TASK_MEMORY_LIMITS.evidencePerRequest, description: 'status读取当前任务或已完成直接依赖的声明来源；complete可引用本任务成功工具结果。仅证明历史观察，不证明需求全部满足或当前版本有效' })),
  parentGoalId: Type.Optional(Type.String({ description: '目标归属ID，只分组、不创建执行栈' })),
  summary: Type.Optional(Type.String({ description: '规划摘要或修正方向' })),
  constraints: Type.Optional(Type.Array(Type.String(), { description: '顶层共同约束。普通 replan 省略时继承，显式列表替换，仅明确撤销全部时传 []。插入目标时仅约束新目标。单项限制写入 task，通过条件写入 acceptanceCriteria。' })),
  revisionId: Type.Optional(Type.String()),
  retainTaskIds: Type.Optional(Type.Array(Type.String(), { description: 'replan时仅填写需要原样保留的pending任务ID；已完成任务自动保留，不要填入' })),
  tasks: Type.Optional(Type.Array(workflowTaskSchema, { minItems: 0, description: '依赖优先的顺序任务；建议不超过 ' + WORKFLOW_RECOMMENDED_TASKS + ' 项，不是硬上限；replan时仅放新增或替换任务，须使用未出现过的新ID，并同步更新依赖' })),
  reviewRequired: Type.Optional(Type.Boolean({ description: '仅 plan 或普通 replan 使用。用户明确要求先审阅时设为 true，保存后等待批准再派发；false 不取消已登记的审阅要求' })),
  taskId: Type.Optional(Type.String()),
  workflowId: Type.Optional(Type.String()),
  planVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  sessionId: Type.Optional(Type.String()),
  recoveryGeneration: Type.Optional(Type.Integer({ minimum: 0 })),
  attemptId: Type.Optional(Type.String()),
  handoffId: Type.Optional(Type.String()),
  confirmUnknownOutcome: Type.Optional(Type.Boolean({ description: '模型布尔值不构成未知结果重放授权，必须由用户命令或面板确认' })),
  completionSummary: Type.Optional(Type.String({ description: 'complete 记录实际交付、关键位置和行为变化，包含不能从编辑记录恢复的结果' })),
  implementationRationale: Type.Optional(Type.String({ description: '关键决定、原因和适用条件' })),
  receipts: Type.Optional(Type.Array(Type.Object({
    summary: Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }),
    evidenceId: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }),
  }, { additionalProperties: false }), { maxItems: DELIVERY_LIMITS.receipts, description: 'complete 可选，关键回执写脱敏单行摘要及本任务成功来源 observations[].id。与 evidenceIds 合计最多 8 个不同来源。仅选允许后续直接依赖查原文的来源，不贴日志、密钥或签名链接。' })),
  followUps: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }), { maxItems: DELIVERY_LIMITS.followUps, description: 'complete 时仍需处理或用户确认的非验证事项，每项一行。失败及未执行检查写 verification，未满足当前必要验收时用 block。' })),
  resolutions: Type.Optional(Type.Array(Type.Object({
    issueId: Type.String({ minLength: 1, maxLength: DELIVERY_LIMITS.text }),
    verificationIndex: Type.Integer({ minimum: 1 }),
    evidenceId: Type.String({ minLength: 1, maxLength: TASK_MEMORY_LIMITS.evidenceIdLength }),
  }, { additionalProperties: false }), { maxItems: DELIVERY_LIMITS.resolutions, description: 'complete 时仅关闭确已解决的直接依赖事项。照抄派单中的 issueId，指向本次 verification 的通过项序号（从 1 开始）及 evidenceIds 或 receipts 中已声明的当前执行尝试成功来源。明确写出核对结果，不以同名或历史记录代替。' })),
  verification: Type.Optional(Type.Array(Type.Object({
    check: Type.String({ minLength: 1, description: '可识别的实际检查项或完整验证命令' }),
    status: StringEnum(WORKFLOW_VERIFICATION_STATUSES),
    details: Type.String({ minLength: 1, description: '真实结果、失败原因或未执行原因；不得用说明文字覆盖 status' }),
  }, { additionalProperties: false }), { minItems: 1, description: 'complete 必填。后置人工或系统验收可标为未执行，允许如实记录未通过项。' })),
  outcomeUnknown: Type.Optional(Type.Boolean({ description: 'block时报告已执行操作或副作用结果未知；尚未验证或等待人工验收不属于此状态。仅增加保护，不授权清除未知状态或自动重试' })),
  reason: Type.Optional(Type.String({ description: 'block 时首行写需要用户回答的具体问题或解除阻塞的动作。无需用户决策时直说阻塞原因。补充证据另起一行以“依据：”开头，仅在详情中展示。省去进度流水和恢复命令。' })),
})
