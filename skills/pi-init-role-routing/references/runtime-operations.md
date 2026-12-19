# 工具操作参考（按需读取）

只在对应工具使用、参数或恢复问题出现时参考；正常任务不例行加载。工具schema与运行时校验是实际契约，本文不授予执行权限。

## 检查点与历史来源

- 普通交接在 `sources` 中填写文件路径或当前分支的真实条目 ID，可在 `description` 中注明符号或行号。工作流在成果说明中写明代码位置，按原规则引用 `evidenceIds`。文件可能已变更，编辑成功的回执也未必含有原始补丁。若关键差异只见于补丁或聊天，先说明改动前后的行为与原因，不能仅凭路径或 ID 认定接手方能恢复旧版本。省略源码只针对新写的摘要，不改用户约束、历史证据或完整快照。
- 按需使用 `checkpoint` 保存进展，填写 `expectedMemoryRevision` 和 step、accomplished、remaining、blockers、nextStep。complete、block 或交接均不强制要求 checkpoint。已有有效来源与当前版本时直接复用。
- 执行中缺来源时用一次 `task_workflow(action="status", detail="sources")`，从正文 JSON 取 `observations[].id`、`outcome` 和 `revision`。索引优先保留完整编号和状态，最多为最近 8 条附上首尾摘录，`omittedObservations` 计入省略项。完整记忆见 `detail="full"` 或 `details.taskMemory.memory`。重试前的记录只能按已有任务范围核对，关闭遗留项仍须本次尝试的成功来源。
- 来源 ID 取工具结果的 session entry ID，不使用 toolCallId、messageEntryId 或外部归档 ID。observations 数量有限，仍能核验的本任务历史来源可复用。按 outcome 如实记录失败观察。accomplished 没有成果时可传 []，每项实际成果的 evidenceIds 须非空，不为凑来源执行额外工具。
- `complete` 用 `completionSummary` 说明实际变化，用 `implementationRationale` 保留决定和原因。关键回执可在 `receipts` 中写入最多 4 项 `{summary, evidenceId}`，例如已创建的提交号及其真实来源。只选择可向直接依赖分享原文的成功结果，摘要需脱敏，不能含密钥、签名链接或日志正文。与 `evidenceIds` 合计最多 8 个不同来源。无可分享来源时保留必要的脱敏事实，不编造 ID。
- 用 `followUps` 逐项记录仍需处理的非验证事项，最多 8 项。每条回执摘要和待办限单行 256 字符。未执行和失败检查放在 `verification`，当前必要验收受阻时仍用 `block`。编辑索引仅供追溯，不提供原文读取授权。
- 实际解决直接依赖中的失败、未执行检查或待办后，可在 `complete` 提交 `resolutions`（最多 16 项）。每项包含派单给出的 `issueId`、本次 `verification` 通过项的一基序号 `verificationIndex`、本次执行尝试已通过 `evidenceIds` 或 `receipts` 声明的成功来源 `evidenceId`。重试前的来源可作历史参考，不能用于本次补验。例如 `{"issueId":"export:check:2","verificationIndex":1,"evidenceId":"sample-result"}` 将导出任务的第 2 个检查与本次第 1 个通过项关联。按实际覆盖范围逐项引用，不能用无关的成功来源、历史验证或猜测替代人工确认。缺少有效依据时保留提醒，禁止为关闭提醒额外执行副作用。
- 缺revision时使用运行时错误已给出的当前值，不为补字段循环查status；revision陈旧时按需一次full status核对最新checkpoint/remaining/nextStep，合并有效进展后再决定提交，不只替换revision覆盖新进展。查询不解除身份、恢复或防轮询守卫。
- 直接依赖的交付记录随任务派发。查看长取舍和完整检查用 `status(detail="full")`。按需用 `status(evidenceIds)` 取本任务或直接依赖已声明的工具原文，每条最多 4096 字符，长结果保留首尾。memoryFiles 最多 16 个项目相对文件，只记内容 hash。历史引用、指纹和工具成功不代表当前验收通过。
- `/devflow fresh` 是普通会话与托管工作流共用的用户命令，预览并确认后才进入安全换session流程；活动工作流仍走原有受保护交接路径。`/devflow workflow fresh` 保留为兼容入口，`resume` 留在原会话。这些命令不是新的task_workflow工具动作。
- 用户明确要求准备工作流交接时，当前执行角色按需复用或保存进展，再对未完成的活动任务调用 `task_workflow(action="block", ...)`，reason说明用户要求暂停及未完成内容，outcomeUnknown按实际结果填写；只有真实完成并验证后才可complete。checkpoint只保存进展，不会暂停活动任务，也不证明可fresh；普通保存检查点不自动block。工具未结束或副作用未确认时保留真实未知状态，不为通过交接填写false。block若因待重规划进入replanning，应按真实返回状态处理，不宣称已到交接边界。
- 已处于 `task-blocked` 时不为交接先retry业务。若reload后只是职责恢复待确认，依据原未完成任务核对执行职责，通过 `switch_role` 确认；不因交接准备切到docs-commit。确认职责不解除业务暂停、不授权重放。结束当前回合后再由用户运行fresh，核验至少已有一个完成交付物、无活动任务、工具已结束、结果已知及其余停止/恢复/配置条件；block成功不是可交接证明。安全门拒绝时按具体原因处理，不用反复status、切角或retry探路。目标保留原阻塞原因，按原恢复动作继续。
- 大工作流使用源session的hash快照引用，保留源文件，预览摘要不替代完整状态。新会话仍遵守职责恢复与未知结果保护。
- 普通会话无需工作流：当前已确认的非architect执行角色在现场稳定、当前执行结束后调用 `session_handoff`，显式填写 `goal`、`constraints`、`completed`、`remaining`、`verification`、`unknowns`、`nextStep`、`sources`；无内容的数组使用 `[]`。可选 `decisions` 记录影响下一步的跨角色关键结论、关键理由、必要的否决方案与适用边界，并用 `confirmed`（用户已确认/既定契约）、`proposed`（建议）、`unverified`（未验证假设）区分效力。可选 `approachesTried`（含 `approach`、`outcome` 及可选 `sources`）记录已尝试但失败或排除的方案、实际观察/排除原因及可选来源，防止目标会话重复试错；未证实原因须注明待确认，不冒充已验证结论。正文保留关键结论，详细论证可引用来源但不会自动展开。无决策或无已尝试路径可省略或传空数组；理由不明可省略、留空或写待确认，不补造。遗漏检查是准备指导而非保存门槛，旧快照仍兼容。用户可先说“请用 `session_handoff` 准备短交接，记录目标、约束、已完成/待办、跨角色关键决策及理由、已尝试失败或排除路径、历史验证及来源、未知项和下一步”，等待工具返回后直接执行 `/devflow fresh`。验证项和已尝试路径中提供的来源只能是当前session条目ID或文件位置，不能使用旧会话的外部观测归档ID；验证项必须引用历史来源。工具只持久化所选背景，不创建session或续跑。32 KiB 是完整存储上限，不是token数；超限拒绝，不截断。新输入、其他工具活动或branch变化会让快照失效，因此准备后不要插入其他输入或工具操作。
- 仅当影响后续执行时，复用已观察的工作目录、工具入口、依赖缓存及必要非敏感选项到constraints，在verification保留已验证完整命令、真实结果及来源，nextStep沿用这些条件。缺失条件写unknowns，不为交接扫描env/.env或重跑验证；凭据只记录变量名或安全获取方式，不复制值。不新增交接必填字段或自动采集流程。
- 缓存失配每会话最多提醒一次。状态栏累计成功保存的合格样本数和估算额外成本，重开同一会话时恢复。项目须受信任、UI 可见且会话报告过缓存使用，单次估算失配超过 1,024 个 token 且额外成本严格超过 $0.50 才计入。估算依据 Pi 提供的用量和模型价格，不比较完整提示前缀。请求失败、中止或缺少可靠数据时不提醒。提醒不自动准备交接、换会话或暂停任务。未结束的工作流按上述工作流条件交接，普通会话才用 `session_handoff`。
- `fresh` 会展示预览并等待用户确认，确认前重新核对session、branch和快照。目标只包含选定的历史背景，不继承完整历史/旧执行身份，也不自动继续任务。若交接结果未知，来源保持冻结；先检查是否已有目标，不要从来源再次创建。目标确未创建时，由用户在来源再次运行 `/devflow fresh` 并确认放弃；模型不得代替用户确认或建议跳过目标核对。已有待核对包时，在目标运行 `/devflow fresh` 只做核对，不创建第二个session。旧冻结工作流不能用普通会话路径绕过，也不能通过 `resume`/`retry`/`replan` 清除未知结果。

## 暂停与未知结果恢复

- 任务的 `handoff-outcome-unknown` 是本次任务执行结果未确认，与跨session交接的源冻结/目标核对不同；不要引导fresh。先核对实际副作用，再由用户执行 `/devflow workflow retry <taskId> --confirm-unknown-outcome` 或使用工作流面板的未知结果确认重试入口。该动作授权新attempt，不是证明旧执行成功；模型不得自动执行或用布尔值替代用户确认。
- 用户说“继续”可以清除自动停止，但不清除已持久化的业务暂停或未知结果。`switch_role` 确认/复用职责也不解除这些门；回执应说明仍待处理的原因及具体恢复入口，不能仅因职责匹配声称可继续任务。已有状态和下一步时直接沿用，不为解除暂停反复status或换角。
- 暂停期间读取来源时只使用守卫允许的查询工具；把read包在codemode中不等于原生read，顶层执行工具仍可能被拒绝。模型请求零token、overloaded或fetch failed不足以证明工具收敛、原文持久化及身份都满足安全快续接条件，不能据此删掉未知状态。

## 结果获取与退役数据

- No matching sections found只表示未检索返回，不证明命令无输出或成功。补取原结果，不重复执行已有副作用或重跑整批命令。
- session与SDK提供的Skill名称/路径是发现依据，不拼猜.pi/skills路径。项目外公共Skill只能通过宿主允许的读取渠道获取。
- sync命令、托管模板同步和基线更新已移除；初始化只补缺失，已有项目文件由维护者编辑。正式证据、结构澄清、嵌套执行和/fast已退役；相关旧工作流记录保留并走明确诊断，检查副作用后才可使用受保护discard-recovery隔离。
- 原session、外部观测归档或worktree可能仍是验证来源；没有明确所有权与存活引用检查，不自动删除或回收。
