# pi-devflow AI 协作指南

pi-devflow 通过 `/devflow` 管理职责、模型、工作流、会话交接和诊断。通用流程见随包发布的 [pi-init-role-routing](skills/pi-init-role-routing/SKILL.md) 和当前角色说明。具体编码约定按需查阅 [Clean Code](skills/pi-init-role-routing/references/clean-code.md)。

## 项目约定

- 开发期只修改源码。安装或同步本机 Pi package 副本须用户明确要求。
- 一般工程选择由执行者决定。新增行为、契约、权限或数据结构须有可追溯的需求或决策，可直接引用已有用户请求或项目记录。
- 按实际执行环境选择命令。Windows 下 `pi.exec` 直接启动进程，找不到 CLI 时先用 `where.exe` 核实入口及 `.cmd` shim，再决定是否安装。
- 本仓库 Git 身份为 `CGOSU <dev@cgosu.com>`。整项交付通过适用检查后，默认创建中文 commit，仅提交本任务改动。已有或暂存改动归属不清时暂停提交。push 须用户明确授权。
- 跨项目知识库遵循用户级 `skill-config` 的 `references/global.md`，项目明确约定优先。缺少指南或相应规则时，仅使用已确认的本地检出。只写可复用经验，先在该检出执行 `git pull --ff-only`，失败即暂停更新。知识库改动可单独创建中文 commit。

## 验证要求

用 `mise tasks` 查工程命令。日常用 `mise run test test/文件名.test.js` 运行受影响模块及直接关联的回归。缺少 mise 时用 `npm test -- test/文件名.test.js`。仅为行为变化留下的覆盖缺口补测试，保留仍有效的回归。纯展示默认免补测试。

仅在用户明确要求、改动涉及测试基础设施或依赖配置、跨模块影响无法用定向测试界定，或发布前需要整体回归时跑全量。普通收尾和提交沿用本次验证范围。实现、测试、依赖和配置均未变时可复用已通过的结果，并说明依据。

<!-- pi-init:managed:start fast-path-wrap-up -->
## Fast Path 项目约定

符合公共 [Fast Path](skills/pi-init-role-routing/SKILL.md#自动-fast-path) 的指定文档或项目记录微调也可走快速路径。涉及视觉判断时按 [UI 视觉验收](skills/pi-init-role-routing/SKILL.md#ui-视觉验收) 核对实际渲染。若产生后续工作需要的新事实、决定、问题或验证依据，则退出快速路径并更新相应记录。
<!-- pi-init:managed:end fast-path-wrap-up -->

## 会话收尾

按关键词查阅相关记忆，仅在后续工作需要时更新。一事一处，优先修订已有条目，有日期的条目按倒序排列。

- [当前状态](docs/current-state.md) 记必要现状和待办。[决策](docs/decisions.md) 记影响后续实现的取舍和原因。
- [陷阱](docs/pitfalls.md) 记可复发且值得预防的问题。[会话记录](docs/session-log.md) 留存难以重建的调查或验证依据。

普通完成情况和验证结果写入交付回复或提交说明。
