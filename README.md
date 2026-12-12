# pi-devflow

Pi DevFlow 是 Pi 的开发工作流扩展。运行 `/devflow` 打开控制中心，管理角色与模型、任务、会话交接和运行诊断。日常使用无需先初始化项目。

仓库已更名为 [CGOSU/pi-devflow](https://github.com/CGOSU/pi-devflow)。已通过 Git 安装的用户请先[更新安装来源](#更新已有的-git-安装)。公共 Skill 名称 `pi-init-role-routing`、项目配置和历史会话标识保持不变。

升级到提供 `/devflow` 的版本后，请将脚本和快捷键中的 `/pi-init` 改为 `/devflow`，保留子命令和参数。原先无参数执行快速初始化的脚本应改用 `/devflow init`。新版已移除旧命令。

## 能做什么

- 使用随 package 发布的 `pi-init-role-routing` Skill 提供通用职责规则；支持按职责模型映射或固定模型 Auto 强度自适应。
- 在 Pi 中切换职责、配置自动换角方式，并查看或管理任务工作流。
- 在 Pi 已信任的项目中自动识别 mise 任务，提示模型优先使用项目已有的任务入口。
- 提供 `/blackbox` 运行诊断，以及独立的 `pi-usage` 用量统计命令。
- 按需[初始化项目](#初始化项目)，补齐缺失的 `AGENTS.md`、`docs/` 项目记忆和 `.pi/role-models.json`。
- 支持[本地诊断采集](docs/diagnostics-collection.md)，将指定的扩展日志与关联会话汇成带来源的离线报告。

## Pi 如何识别 mise 任务

扩展在每轮提问时重新检查项目，无需运行 `/devflow init` 或修改 `AGENTS.md`。如果 Pi 已在运行，先确保它加载的扩展副本已更新，再执行 `/reload`。之后增删任务，下一轮即可生效。

插件从当前目录向上查到最近的 Git 仓库根目录。没有 Git 仓库时只检查当前目录。它查找常见的共享 [mise 配置](https://mise.jdx.dev/configuration.html) 中的 `tasks` 或 `task_config.includes`，以及非空的[默认任务目录](https://mise.jdx.dev/tasks/task-discovery.html)。只有 `[tools]` 的配置不会触发提示。

无论项目新旧，Pi 在获准修改工程配置时，按[公共 Skill](skills/pi-init-role-routing/SKILL.md#mise-配置)核实配置是否缺失。确认没有 mise 配置或文件任务且有可用命令时，AI 默认在项目根目录创建 `mise.toml`。没有任务提示并不能证明配置缺失。仅启动 Pi、只读咨询或运行初始化脚手架都不会自动写入此文件。

这是静态识别。插件只提示首个匹配位置和其中已声明的常用任务名，不发送脚本或环境变量，不执行 mise，也不自动授予信任。它跳过符号链接、超过 256 KiB 或无法解析的配置，不合并全局、环境专用或本地覆盖配置。具体任务、参数和副作用以项目定义为准。需要时可在确认配置可信后用 `mise tasks` 核对。

## 安装

### Git 精简安装（推荐）

首次安装使用 `dist` 分支。

```bash
pi install git:github.com/CGOSU/pi-devflow@dist
```

`dist` 分支只包含 npm 白名单中的运行文件，不含 `test/`、测试运行脚本或开发依赖声明。安装精简版时须显式指定 `@dist`。项目级安装加 `--local`。

### 更新已有的 Git 安装

1. 用 `pi list` 查看安装范围。在用户级 `~/.pi/agent/settings.json` 或项目级 `.pi/settings.json` 的 `packages` 中找到原条目。
2. 把来源中的 `CGOSU/pi-init` 改为 `CGOSU/pi-devflow`。对象条目只改 `source`，保留原有分支、版本和资源筛选。项目若单独筛选或禁用了此包，也要更新对应来源。不要另加一份。
3. 重启 Pi 后用 `pi list` 核对。仓库更名不会自动发布新代码，`/devflow` 是否可用取决于所用分支或版本。

### 构建精简分发目录

维护者可在 GitHub Actions 中手动运行 **Update dist branch**。推送到 `master` 或推送 `v*` 标签也会触发。工作流通过 mise 验证安装包并构建分发目录，内容有变时才提交并推送 `dist`，保留该分支已有历史。首次运行需要仓库允许 Actions 写入内容。若 `dist` 受分支保护限制，需配置对应写入权限。

在源码仓库按[开发与测试](#开发与测试)配置 mise 后，可在本地构建，无需安装开发依赖或推送分支。

```bash
mise run build:dist
# 或指定一个不存在或为空的输出目录
mise run build:dist /tmp/pi-devflow-dist
```

构建需要 Bash、Node/npm 和 tar；默认输出 `dist/`，不会覆盖非空目录，也不会安装依赖或同步本机插件。生成的分发目录没有开发依赖及开发命令，Pi 安装时仍会安装运行依赖并执行启动器安装脚本。

### 精简安装包（不含测试）

在源码仓库生成 `pi-devflow-<版本号>.tgz`。安装包按 `package.json` 的 `files` 白名单打包，不包含测试目录和测试运行脚本。

```bash
mise run pack:plugin
```

如果曾按旧包名通过本地安装包接入 Pi，先用 `pi remove "$HOME/.pi/agent/local-packages/node_modules/pi-init"` 取消旧目录的注册，避免加载两份扩展。Git 安装无需此步骤。

将安装包复制到目标机器，在安装包所在目录执行以下 Bash 命令，文件名替换为实际版本。

```bash
npm install --prefix "$HOME/.pi/agent/local-packages" --omit=dev --omit=peer ./pi-devflow-2.0.11.tgz
pi install "$HOME/.pi/agent/local-packages/node_modules/pi-devflow"
```

首次安装需联网下载运行依赖。升级时安装新版 `.tgz` 到同一前缀目录，然后重启 Pi。此方式不会自动从 Git 更新，需重新生成或取得新版安装包。

### Git 安装（完整仓库）

```bash
pi install https://github.com/CGOSU/pi-devflow
```

此入口用于开发，会克隆包含 `test/` 的默认分支，不受 npm `files` 白名单影响。日常使用请选择上述 `@dist` 分支。

最低支持 Pi 1.6.1 和 Node.js 22.19.0。`pi-ai`、`pi-coding-agent`、`pi-tui` 的 peer 范围均为 `^1.6.1`，开发与测试固定使用 Pi SDK 1.6.1。使用 Pi 1.5.x 或 1.6.0 的用户须先升级 Pi，或继续使用旧版 `pi-init`。

本地双版本验证示例：`node scripts/sdk-contracts.js ~/.pi/agent/install/releases/1.10.0 1.10.0`。将两个参数换成受信任的本地发行目录和对应版本。脚本在独立临时副本中核对四个 Pi 包的实际解析路径和版本，先跑仓库基线，再跑指定版本，不安装依赖或更新宿主。

共用用例通过 SDK 的 ExtensionRunner、SessionManager 和本地模拟 Provider 等入口验证职责与推理强度、系统消息、压缩和会话交接；嵌套回执、请求失败恢复和停止使用扩展事件夹具，不代表在线 Provider 或真实终端验证。仅基线运行直接读取 pi-ai 内部文件、Jiti 加载及借用 AgentSession.prompt 私有方法的探针（1.10.0 已改变内部校验调用）。

安装后重启 Pi，在项目中运行 `/devflow` 打开控制中心。扩展更新后的下次新启动会显示 `CHANGELOG.md` 中比上次已见版本更新的条目；首次安装只记录版本，不显示历史更新。也可以直接在本仓库试用：

```bash
pi --no-extensions -e ./extensions/index.ts
```

## 使用独立的 skill-config 指南

[CGOSU/pi-skill-config](https://github.com/CGOSU/pi-skill-config) 独立维护工程工具指南，以及 Skill 和扩展的来源清单。维护者可用 SSH 地址 `git@github.com:CGOSU/pi-skill-config.git`。

Pi 已能发现 `skill-config` 时直接复用。只有本地副本时，在目标项目中为本次会话加载它。

```bash
pi --skill "$HOME/code/skills/skill-config"
```

没有本地副本时，待远端发布指南后，经授权可将它装为 Pi 用户级包。

```bash
pi install git:github.com/CGOSU/pi-skill-config
```

Pi 负责包版本更新。Pi 1.8.0 的启动更新提醒会跳过本地路径和带显式 Git 引用的包，包括扩展的 `@dist` 安装。指南使用默认分支，不加 `@main`。

收到指南更新提醒后，用 `pi list` 确认登记的来源，再用 `pi update <来源>` 单独更新它。在会话中执行 `/reload` 后查看差异。本地目录由维护者自行更新。Pi 启动时可能补装已登记但缺失的包，指南新增的条目不会因此自动登记或安装。

Pi 已发现指南且信任当前项目时，扩展在交互会话启动时离线比对一次。首次检查或发现变化时提示，不逐轮扫描或联网。检查在 Git 工作树内向上找最近的项目清单，工作树外只查当前目录，不递归查子目录。多项目仓库请进入目标成员，实际启用的依赖和版本由 Agent 核对。

仅登记 `pi.skills` 的包仍是成员边界，但没有直接依赖、脚本、入口等工程信号时，只在该目录和 `src/` 各检查最多 256 项，不因登记本身推荐 TS/JS 工具。启动提醒比较 `package.json` 的工程识别结果和直接依赖分组、名称与版本，不因描述、格式或键顺序变化提醒。旧基准可能提示一次重新审阅，不会自动覆盖。

| 命令 | 操作 |
| --- | --- |
| `/devflow skills` | 只读查看当前目录的资源和清单差异。 |
| `/devflow skills sync` | 在空闲的交互会话中，让 Agent 核对 mise 任务和资源差异，获准后再处理。 |
| `/devflow skills ack` | 看过差异后，将当前比对基准按目标目录保存在 Pi 用户目录的 `devflow-skills/` 下。预览后改动工程清单须重新查看。 |

在 `/devflow` → **初始化（可选）** 中也可以选择“查看资源差异”“核查资源与 mise”和“确认已审阅”。这三项不授权安装、启用或卸载。清单删项只停止推荐。

“项目已固定”表示清单未指定版本，项目设置为同源 Skill 登记了完整 Git 提交号或 npm 精确版本。离线检查不能确认归属、实际启用或是否最新，也不表示需要升级。用户级固定、扩展、分支或标签、范围和混合版本仍须核对，保留原件。

## 初始化项目

打开 `/devflow` → **初始化（可选）**，按需要选择配置范围。选择配置操作即授权 Agent 按独立指南执行该范围的安装和兼容更新。需在受信任项目的空闲交互会话中使用。

| 菜单操作 | 执行范围 |
| --- | --- |
| 配置项目 | 核对远程版本，配置适用的 Skill，检查并补齐 mise 的 `fmt`、`lint`、`fix`、`test`、`check`。保留已有工具、任务和增量测试规则。 |
| 配置本机 | 使用用户级指南，为当前用户安装、更新并启用通用 Skill 和扩展。扩展可执行代码。 |

两项操作分别调用 `/skill:skill-config 配置项目并配置 mise` 和 `/skill:skill-config 配置本机`。仅打开菜单不会修改配置。指南未加载时会提示如何接入。

手动初始化是可选操作。需要补齐协作文件时，在控制中心选择快速初始化或高级初始化，也可以直接运行下列命令。

```text
/devflow init [目录]      快速初始化，省略目录时使用当前目录
/devflow advanced [目录]  高级初始化
```

快速初始化和高级初始化只创建缺失的协作说明、项目记忆和角色模型配置，已有同名文件及符号链接原样保留。已有文档由维护者直接编辑。角色模型通过 `/devflow config` 和 `/devflow save` 修改。只有实际创建当前项目文件后才自动 reload。

默认中英文模板面向 CGOSU 项目，包含知识库、仓库 Git 身份及任务完成后默认中文提交的约定，push 仍需明确授权。知识库默认地址和读写规则由用户级 `skill-config` 维护。缺少指南或相关规则时，仅使用已确认的知识库本地检出。其他团队使用前应调整这些项目约定。

初始化优先保留用户填写的测试命令，明确留空则标为待补充。自动推断时优先使用[静态识别](#pi-如何识别-mise-任务)到的同名 mise 任务，其次使用已有的包脚本。只有 `test` 列为测试入口，`lint`、`typecheck` 和 `check` 单列为检查入口。初始化不执行这些命令，也不根据文件任务目录猜测任务名。

包脚本优先采用 `package.json` 的 `packageManager`，其次根据已有锁文件判断。无声明且锁文件对应不同管理器时，不推断包脚本命令。没有声明或锁文件可供判断时默认使用 pnpm。初始化不安装工具或转换锁文件。

项目文档由维护者维护。公共 Skill 与角色规则随插件更新，通过 `/reload` 或重启生效，不会自动覆盖已有项目文档。

## 常用命令

在终端交互界面（TUI）中运行 `/devflow` 打开控制中心。非 TUI 模式下无参数只提示用法，不写入项目。

| 命令 | 用途 |
| --- | --- |
| `/devflow` | 打开控制中心 |
| `/devflow config [role-id\|workflow]` | 配置角色/模型，或配置工作流策略 |
| `/devflow role <role-id>` | 切换到指定职责 |
| `/devflow save` | 保存角色模型配置 |
| `/devflow fresh` | 预览并确认交接后创建新会话；普通会话与工作流统一入口 |
| `/devflow workflow status\|resume\|retry\|cancel\|fresh\|stop` | 查看或管理当前工作流；`workflow fresh` 保留为兼容入口 |
| `/devflow diagnostics`、`/blackbox` | 打开运行诊断 |
| `/blackbox resume <scope>` | 检查后仅恢复 `project`、`global` 或 `handoff` 记录器的后续采集；不重放任务 |

### 代码结构审阅

已不再提供 `/large` 专用命令或自动扫描。需要审阅时，直接用自然语言说明范围和关注点，例如：

> 请对 `[目录或文件范围]` 做一次只读代码结构审阅，重点检查模块职责、依赖关系、重复逻辑和大文件的拆分价值。不要仅因行数多就建议拆分；每项建议请给出代码位置、依据、收益、风险和优先级，不要修改文件。

如需直接实施重构，请明确说明允许修改的范围，并要求保留现有行为、执行相关验证。

**开始新任务，不恢复旧队列**：`/devflow workflow cancel` 和面板中的「取消当前工作流」都只结束旧队列，不回滚副作用，也不解除 `/devflow workflow stop` 或「停止工作」留下的会话暂停。旧队列已取消或完成、会话仍暂停时，在空闲的 TUI 会话中打开 `/devflow workflow status`，选择「解除暂停，开始新任务」并确认，再另发新任务。面板不会自动发送消息、重试旧任务或确认未知副作用；`resume`、`retry` 和「继续」不能代替这一步。若仍有职责恢复、会话交接等保护，或会话无法写入解除记录，操作会被拒绝，会话仍暂停。

### 职责与工具权限

活动任务明确指定的职责和用户分工优先。项目也可以配置自定义角色。所有角色都在脚本外直接调用 `switch_role` 和 `task_workflow`。跨职责切换请单独发起，交接后再按新职责使用工具。

| 职责 | 可做的工作 | 边界 |
| --- | --- | --- |
| `architect` | 本地读代码、查符号和调用关系、批量筛选证据、规划和调整任务 | 不运行项目、不写入、不使用 shell、浏览器、原生 `codemode` 或 MCP，包括只读 MCP |
| `developer-test` | 调查、实现、验证、直接说明和已授权的整项收尾 | 沿用执行权限及工作流约束，可用原生 `codemode` |
| `docs-commit` | 独立取证、文档、版本及已授权的 Git 收尾 | 不改业务代码。直接或嵌套的 `edit`、`write` 会检查常见源码和构建文件 |

Pi 按职责向模型展示工具，保留用户原来的启用设置。架构师优先用 `read` 读已知文件，用 `ffgrep` 或 `grep` 找文本，用图工具查调用关系。需要关联或筛选结果时，在受信任项目中可用 `architect_codemode` 合并本地查询。示例脚本只返回包含目标符号的行。

```js
const source = await tools.read({ path: 'src/workflow.ts' })
return source.split('\n').filter(line => line.includes('workflowReplanIdentity'))
```

脚本内用 `ALL_TOOLS` 查看实际可用的查询。正常重规划中，一批工具被拒只计一轮。获得有效查询结果会清零，连续三轮被拒且没有有效查询才停止自动续跑。详见[权限和其他本地查询的配置](docs/role-continuity.md#本地只读查询)。

### 模型和推理强度

以下两种策略均自动应用。切换角色、模型和推理强度时无需额外确认。

- **按职责配置（`roles`，默认）**：在「角色与模型」中为标准或自定义职责配置 `provider`、`model` 和 `thinkingLevel`。职责切换时自动应用对应映射；未配置映射时沿用当前 Pi 会话模型及推理强度。
- **固定模型 Auto（`modelStrategy: "auto"`）**：指定一个固定模型、起始推理强度及最小/最大范围（最小 ≤ 起始 ≤ 最大）。模型保持固定，切入 `architect` 自动设为最高强度（`maxThinkingLevel`）、切入 `docs-commit` 自动设为最低强度（`minThinkingLevel`）并直接视为已定档；`developer-test` 及自定义角色默认起始强度，并按任务与阶段复杂度在范围内自适应调整；变化只影响后续请求。原职责映射会保留但暂不使用，切回 `roles` 后恢复。

两种策略的配置相互保留，菜单改动先暂存于当前会话；按 `Ctrl+S`/`F2` 或运行 `/devflow save` 才写入项目配置。固定模型示例中的 provider/model 是占位符，请从 Pi 已注册模型列表中选择：

```json
{
  "schemaVersion": 3,
  "modelStrategy": "auto",
  "autoModel": {
    "provider": "<provider-id>",
    "model": "<model-id>",
    "initialThinkingLevel": "medium",
    "minThinkingLevel": "low",
    "maxThinkingLevel": "high"
  }
}
```

旧配置中的 `mode: "confirm"` 或 `mode: "manual"` 不会在加载、重载或普通保存时静默升级为全自动。受信任项目中打开 `/devflow config`，在「角色与模型」选择“启用全自动并迁移旧配置”，再显式保存，才会迁移为 schema 3 并清除旧模式字段；旧 `mode: "auto"` 本来就是自动行为，不需要这项授权。迁移时仍保留角色映射和其他自定义配置字段。

固定模型 Auto 的强度按角色基线与任务范围共同决定：切入 `architect` 或 `docs-commit` 时自动应用配置的最高/最低强度并记录已定档，无需额外评估调用；`developer-test` 等职责在切换或确认时即可随 `switch_role` 一并传入 `thinkingLevel` 和简短理由一步定档，也可在任务入口或阶段复杂度/风险实质变化时单独评估（如转入纯文档/收尾降至最低，遇到高风险或连续失败升至最高）；简单无工具问答不新增调用。工作流按 `workflowId + taskId` 识别任务，普通输入只有在确为独立任务时才开启新评估（同职责传 `taskBoundary: true`）；继续和内部续跑不会自动重复评估。漏评估最多追加一次非阻塞提醒，不新增工具或硬门控、不暂停或重放操作。评估沿用固定模型，不调用分类模型；提示和交互仍可能增加 token、费用或时延，不保证节省成本或每次选到最佳强度。

用户在 Pi 宿主手动更改推理强度后，Auto 自动调档暂停，须在模型策略菜单显式恢复 Auto；这只是用户手动接管保护，不是另一种运行模式。无论策略如何，模型/凭据/能力不匹配都明确失败，不使用其他模型兜底、不自动重试；用户停止、工作流暂停、恢复和未知结果保护，以及既有职责权限边界均保持有效。

任务编排的 `workflowMode` 与模型策略独立：`off` 拒绝新计划，`on` 始终编排，`auto` 默认按数量跳过不超过两项的计划，不自动评估风险。需要持久检查点、恢复或职责调度时，architect 可在 `task_workflow(action="plan", orchestration="required", ...)` 中显式要求编排，包含一至两项的计划也会进入原工作流；`off` 仍拒绝。省略该参数保持原行为，跳过时没有活动工作流，不能用其checkpoint/complete/block。按真实交付物拆分，不为触发编排制造任务。

验证按当前任务验收和风险选择；“真实验证”表示实际执行适用检查，不默认要求每项任务都做真机、人工浏览器或全链路测试。代码完成与系统集成/发布验收分别说明，明确安排的后续人工验收保留待办；长任务应优先在最小代表性贯通链路可运行时及早验证影响后续正确性的关键假设，已有必需验收不能自行省略。具体触发条件与阻塞边界统一见公共[执行与验证规则](skills/pi-init-role-routing/SKILL.md#执行与验证)。

可选工具pi-graph、rg与codemode的分工也由公共Skill及其[协作细则](skills/pi-init-role-routing/references/collaboration-details.md#执行与验证)统一指导；按当前可用能力选择，不要求全部安装，不在初始化模板复制工具细则。

计划顶层的 `constraints` 适用于整个工作流。普通重规划时省略它即可保留原约束，传列表会替换原值，传 `[]` 会清空。插入目标时它只适用于新目标。单项限制写入 `task`，通过条件写入 `acceptanceCriteria`。误填 `tasks[i].constraints` 会报错，原计划不变。

工作流中的任务文件清单默认用于定位，目标与公共契约不变时可自主补充必要的直接关联文件；明确的禁止、隔离及硬范围仍须遵守。长任务的阶段进展不等于完成，无进展暂停也不等于操作结果未知；具体边界见公共[工作流规则](skills/pi-init-role-routing/SKILL.md#模型与单一工作流)。工作流状态栏和最终完成报告中的总耗时不包含已记录的暂停区间，也不包含用户停止自动续跑到明确继续之间的时间；报告含开始时间、结束时间与运行耗时。默认摘要只展示目标、最终结果/进度、时间与必要提醒；逐项任务、验证和约束保留在展开详情中。历史数据缺少可靠暂停计时时显示不可用，不推算旧暂停时间。

- **直接用自然语言改方向**：在受信任项目中，执行中任务或待审计划可以直接收到方向指令。pi-devflow 用一次无工具、低开销（推理档位封顶 `low`，Auto 下遵守 `minThinkingLevel` 下限，超时 30 秒，容忍单一 JSON 代码块围栏）的架构模型请求判断：普通问答原样放行；只改变做法、不改变任务目标、验收、公共契约或权限时，把原指令作为当前任务的一条纠偏输入；这些条件改变或不能确认不变时，等当前任务到达安全边界再重规划。待审计划没有执行中任务，方向变更只能重规划。已有待处理重规划/新目标请求或未配置架构模型时跳过判断并放行普通输入。
- **架构模型与数据范围**：roles 仅使用显式配置的 `architect` 模型（未配置时普通输入直接放行，不借用当前执行模型）；Auto 使用固定模型和受控低档推理。只传本次输入和必要的计划/任务契约，不附带历史会话、仓库文件或凭据；请勿在指令或计划中粘贴敏感信息。判断不会切换当前会话的角色、模型或强度；已配置模型不可用、判断失败、超时或返回多余字段/正文时，交互式对话且有可用确认 UI 时会弹出一次确认，允许按普通问答/消息原样发送（取消则保持拦截，非交互或无确认 UI 时保持拦截），均不自动重试。
- **无需模型判断的显式入口**：用 `问答：<内容>` / `讨论：<内容>` 按普通对话直接放行并剥离前缀，用 `任务纠偏：<指令>` 指导同一执行中任务，或 `重规划：<新方向>` 登记计划变更，均不调用分类模型；斜杠命令直接放行且不会中止正在进行的判断。自动分流产生的修订版，以及待审计划的修订版，都须用 `/devflow workflow resume` 批准后才派发；普通“继续”不等于批准。任何方向指令都不解除停止、恢复或未知结果保护。
- **普通消息并非只读**：`问答：` / `讨论：` 和分类失败后确认发送的消息仍沿用当前工具与工作流权限。绕过分类不会自动登记重规划或批准计划，但不限制接收方在现有权限内执行操作。

## 工作流状态查询

`task_workflow(action="status")` 默认返回当前进度、阻塞原因和下一步；需要完整计划、历史任务、身份与任务记忆时使用 `detail="full"`。`evidenceIds` 仍可定向读取真实来源，UI 展开详情保留完整视图。恢复提示直接给出待确认的任务角色；已有当前状态时执行该恢复动作，不重复查询。等待调度时同角色确认会结束当前回合，由现有调度器派发一次；普通同角色确认继续当前工作。无变化等待状态的重复查询仍会结束当前回合，查询本身不会确认恢复或重放任务。

checkpoint按需保存阶段进展，不是complete、block或交接的新增前置条件。缺少已知有效来源时，一次full status可从任务记忆正文取得`observations[].id`和`revision`；缺revision优先使用错误反馈已给出的值，版本陈旧则先核对已保存进展再决定提交。来源范围、失败观察及字段用法见公共[操作参考](skills/pi-init-role-routing/references/runtime-operations.md#检查点与历史来源)。

## 容量提醒与手动新会话

工作流完成后，后续追问和重开会话会根据当前分支上的任务交接、完成快照及对应的 `complete` 回执核对范围。请求会省去该段内的任务派发提示和已成功的纯工具调用组，保留用户原话、助手文字、工作流操作及交付结果、失败或结果不明的调用组。多段工作流分别核对，中间的普通对话和完成后的新操作照常保留。无法核对时沿用原输入，原会话记录不变。

如果上次用量已经超过模型窗口，Pi 可能在发送追问前自动压缩。此时待摘要历史也会省去上述可核对的成功工具组，但保留直接或脚本内的 `edit`、`write` 记录。压缩时机、近期消息边界和手动 `/compact` 仍由 Pi 管理。

当 Pi 按容量阈值自动压缩时，pi-devflow 会核对当前分支和已保存的会话文件，把待摘要消息里较长的源码读取结果（`read`）和可识别的搜索命中（`grep`、`ffgrep`）简写为路径、行号和原会话条目 ID。回查旧版本需要保留原会话。编辑补丁仍交给摘要模型判断改动，用户消息、近期历史和原始记录不变。来源不明、会话未落盘或文件超过 32 MiB 时跳过相应优化。手动 `/compact`、超限恢复及 70% 提醒不触发此规则。

准备交接时，模型按[交接规则](skills/pi-init-role-routing/references/runtime-operations.md#检查点与历史来源)优先写清改动、理由和回查位置。交接正文不做强制删改，完整快照和证据照常保留。以上优化都不保证源码脱敏。

pi-devflow 直接使用宿主 `ctx.getContextUsage()` 的百分比，与状态栏同源；不再按消息字符数估算，也不额外添加输出或安全余量。低于 70% 时完全隐藏容量状态项（包括“容量”字样）；达到 70% 时显示百分比及“压力偏高”，超过 100% 时显示“超出窗口”，仍只提供软提醒。宿主用量不可用、窗口不匹配或虚拟模型下一物理路由未知时内部记为未知，状态栏不显示该项，不用字符数兜底。宿主指标也不代表请求一定超限，Pi 原生容量保护仍负责真实请求边界。

提醒不阻断请求或工作流、不主动压缩，也不额外请求模型摘要。同一 session/模型/窗口的容量提醒会去重；模型或窗口变化、压缩和新 session 后重新评估，启动、模型切换及压缩回调先清除观察结果；在下一次请求上下文事件或 Agent 收尾时重新读取宿主用量。

在受信任且有可见 UI 的项目中，如果当前会话报告过缓存使用，单次估算失配超过 1,024 个 token 且额外成本严格超过 **$0.50**，pi-devflow 会记录该样本。状态栏显示已成功保存的合格样本数和累计估算金额，重开会话时恢复。比如 `Miss 2 次 ≈$1.85` 表示已记录两次失配。金额根据 Provider 用量和模型价格估算，实际费用以账单为准。

每个会话最多提醒一次，显示本次和累计估算金额。普通会话可用 `session_handoff` 准备短交接。未结束的工作流按下文的工作流交接条件准备。两种情况都由用户运行 `/devflow fresh` 核验并确认。提醒不会自动准备快照、切换会话或暂停任务。

同一 Provider 和模型进入新的工作流任务时，如果历史筛选改变了上一轮保留的消息序列，pi-devflow 将交接首轮作为新的比较基准。该轮照常显示缓存用量，跳过额外成本累计和短交接提醒。仅追加消息的交接和同一任务内的后续请求仍按上述门槛判断。Pi 自带的英文 `Cache miss` 提示由 `/settings` → `Notices` → `Cache misses` 单独控制。

启用[运行诊断](docs/runtime-diagnostics.md)时，缓存读取从正数降到 0 会在 Pi 界面自动显示中文说明，包括任务交接和请求输入的变化。此提示独立于费用门槛。

普通会话无需先创建工作流：当前已确认的非 architect 执行角色可调用 `session_handoff` 准备短交接，显式填写目标、约束、完成项、待办、历史验证及其来源、未确认项和下一步；没有内容的数组也必须显式填写 `[]`。可选 `decisions` 用来保留影响下一步的跨角色关键结论及理由，并区分 `confirmed`（用户已确认/既定契约）、`proposed`（建议）和 `unverified`（未验证假设）；结论与关键理由、必要的否决方案及边界写入正文，详细论证可用来源引用追溯（引用不会自动展开）。可选 `approachesTried`（每项含 `approach`、`outcome` 及可选 `sources`）用来记录排障或实现中已尝试但失败或排除的方案、真实观察结果及可选来源，避免新会话重复走死胡同；未证实原因须注明待确认，不冒充已验证结论。没有决策或无已尝试路径可省略或传 `[]`，依据不明可省略、留空或标记待确认，不要求补造理由。准备时检查重要结论与已排除路径是否遗漏只是指导，不会因语义完整性阻止保存；旧快照仍兼容。你可以先对当前 AI 说“请用 `session_handoff` 准备短交接，记录目标、约束、已完成/待办、跨角色关键决策及理由、已尝试失败或排除路径、历史验证及来源、未确认项和下一步”，等工具结果返回后仍在当前来源会话直接运行 `/devflow fresh`，查看预览并确认；不要先执行 `/new`。该工具只保存有界历史背景，不创建 session、不验证当前事实、不授予执行权限。准备后若出现新输入、其他工具活动或 branch 变化，快照即失效；应在当前执行结束、现场稳定时准备。交接包超过 32 KiB 会完整拒绝、不截断；这是存储上限，不是 token 预算。

`/devflow fresh` 会展示交接预览并等待用户明确确认，确认前重新核对来源 session、branch 和快照。新会话只接收所选历史背景及来源，不继承全部对话、旧执行身份或自动续跑；用户需在目标会话自行决定下一步。若安全门拒绝，提示会显示原因码及处置方向；不要绕过停止/恢复保护或未知工具结果。已结束且配对完整的历史工具失败不会单独阻止普通交接。Pi SDK 在助手回复以 `error` 或 `aborted` 结束时不会调度该回复内的工具提案，因此这类提案不需要虚构 `toolResult`；若同一调用存在工具执行/结果证据，仍作为矛盾拒绝。`toolUse`、`length`、普通缺失配对、未确认操作及真实未完成的嵌套调用仍会拦截。Pi SDK 也可能仅因参数正文过长而省略嵌套回执内容并标记 `complete:false`；只有来源结构、子调用终态及省略阈值均验证后，普通交接才将其视为已收敛。工具收敛不代表失败操作成功或没有副作用；仍未确认的结果应写入交接的未确认项，且不要在目标重复执行。旧安装副本可能仍显示通用提示，需先更新并reload后才能看到新原因码。若迁移结果未知，来源保持冻结；先核对目标，不要从来源重复创建。确认目标从未创建时，可在来源再次运行 `/devflow fresh`：若发现接收方、已有目标激活裁决或会话目录扫描不完整（如超过 500 个 `.jsonl` 文件、存在符号链接或无法读取/解析的会话文件），均拒绝放弃并保持来源冻结；确认目标未创建且经用户确认后，来源取消与目标激活通过来源目录下的互斥锁与单次原子裁决文件严格串行裁决，取消生效后工作流回到当前会话，可重新 fresh 或 resume。已接收交接的目标session重复运行 `/devflow fresh` 只会幂等核对已有背景并提示“本次未新建会话”；若要从该目标继续转出到下一个session，应先在目标运行 `session_handoff` 准备新的背景，再运行 `/devflow fresh`。新准备过期或失败时会明确拒绝，不回退显示旧导入成功。

未结束的托管工作流也使用 `/devflow fresh`；`/devflow workflow fresh` 继续兼容。用户要求“准备交接”时，由当前执行角色按需保留进展，并如实暂停未完成的活动任务；保存 checkpoint 本身不会暂停任务。已暂停的任务不需为交接先 retry；reload 后若仅职责恢复待确认，应核对并确认原执行职责，保持业务暂停。具体步骤见公共[操作参考](skills/pi-init-role-routing/references/runtime-operations.md#检查点与历史来源)。

当前回合结束后，fresh 仍检查至少已有一个完成交付物、无活动任务、工具已结束且结果已知，以及停止/恢复/配置条件；拒绝时显示具体原因和处理方向。符合边界的 `task-blocked` 可保留原阻塞原因转移，目标不自动 retry 或派发；已经转移且内容未变化的阻塞目标再次 fresh 只核对已有交接。暂停或职责确认成功均不代表交接已经完成。

工作流交接超过 32 KiB 时，完整状态、约束、历史成果、检查点和验证来源保存在源 session 的快照中，目标使用含唯一快照标识、hash 和字节数的有界引用；导入时校验并恢复完整状态，旧内嵌包仍兼容。预览摘要不替代完整约束，源 session 必须保留；来源缺失、篡改或转移结果未知时保持冻结，不重复创建。普通 `session_handoff` 的 32 KiB 背景上限不变。70% 仍只是软提醒，不会因上下文占用或 cache miss 自动切换 session；手动交接也不保证 Provider cache hit 或费用下降。

托管工作流的请求上下文视图不改写原 session：仅在任务、branch 和工具组边界可核实时，保留用户约束、失败/恢复/未知结果、完整工具调用与结果配对及当前任务交接后的活动内容；无法安全确认时保留完整输入。普通会话不做语义历史裁剪。实现取舍和验证边界见[设计决策](docs/decisions.md)及[会话记录](docs/session-log.md)。

## 可选：用量统计

安装 package 后可运行 `pi-usage` 查看 Pi 用量；指定时间范围或导出 SVG：

```bash
pi-usage 7d
pi-usage 2026-08-01 2026-08-25 --output usage.svg
```

`pi-usage --update` 可立即更新统计数据。统计输出同时显示插件版本和来源 Git HEAD（例如 `v2.0.11 (git: a1b2c3d)`）；独立启动器记录安装时的来源 HEAD，非 Git 安装只显示版本号。CLI 与 SVG 报告会标明总费用是 Provider 上报、价目估算或混合来源；Provider 上报不等同于账单核对，明细成本及缓存失配额外成本仍按原有估算口径计算。详细诊断说明见[运行诊断文档](docs/runtime-diagnostics.md)。

## 开发与测试

源码仓库使用 [mise tasks](https://mise.jdx.dev/tasks/)，沿用当前环境中的 Node.js（≥ 22.19.0）和 npm。安装插件无需 mise。首次在仓库根目录审阅 [mise.toml](mise.toml) 后运行 `mise trust`，用 `mise tasks` 查看所有任务。

```sh
mise run setup       # 首次开发或依赖变更时运行，会重建 node_modules
mise run lint        # 用 Oxlint 和 Antfu ESLint 检查代码质量和风格
mise run typecheck   # 检查 TypeScript 类型
mise run fmt src/scaffold.ts  # 只格式化指定文件，省略路径会格式化全仓
mise run fix src/scaffold.ts  # 只修复并格式化指定文件，省略路径会修改全仓
mise run check       # 完整质量门禁，依次运行 lint、typecheck 和全量 test
```

`lint` 和 `check` 不修改源码。`check` 不接受参数，定向测试请使用 `test`。`fix` 把同一组路径依次传给 Oxlint 和 ESLint，例如 `npm run fix -- src/scaffold.ts "test/example file.test.js"`。组合任务任一步失败即停止并返回非零退出码。原有 `format` 是 `fmt` 的别名，`format:check` 和 `lint:fix` 仍可单独运行。

`setup` 执行 `npm ci --ignore-scripts`，避免安装本机 Pi 启动器。其他任务复用同名 npm 脚本。未安装 mise 时仍可用 `npm run check`、`npm test -- test/文件名.test.js` 或 `npm run build:dist -- 输出目录`。Antfu 8.3 和其作用域内的 `eslint-plugin-regexp` 版本固定用于保留 Node 22.19.0 支持，升级时需在该版本重新验证干净安装。

日常按改动选择测试文件，文件名和筛选选项直接跟在任务名后。仅在需要全量回归时使用 `check` 或不指定文件的 `test`。

```sh
mise run test test/runtime-diagnostics.test.js test/handoff-diagnostics.test.js
mise run test --test-name-pattern='故障风暴' test/global-diagnostics.test.js
# 需要整体回归时运行，默认只发现 test/**/*.test.js
mise run test
```

无文件参数时，包括仅提供名称过滤选项时，使用上述受限发现范围；`test/support` 中的普通辅助模块不会被当作独立测试入口。Node 负责文件匹配和执行，[项目最低版本 Node 22.19 已支持测试 glob 与 mock timers](https://nodejs.org/download/release/v22.19.0/docs/api/test.html)。启动器保留隔离预加载与真实退出码，不解析改动来猜测应该跳过哪些测试。

常用选项 `--test-name-pattern`、`--test-skip-pattern`、`--test-reporter`、`--test-reporter-destination`、`--test-concurrency`、`--test-timeout`、`--test-shard` 同时支持空格或 `=` 形式；其他带值选项使用 `--key=value`，由当前 Node 校验。未知裸选项会明确拒绝，`--` 后只接受文件选择。

新增/精简用例、复用已有结果及全量验证的条件统一遵循 [AGENTS 验证要求](AGENTS.md#验证要求)，不按用例年龄或长期通过自动删除回归。
