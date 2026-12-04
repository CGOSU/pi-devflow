import type { BeforeAgentStartEvent, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { findProjectTasks } from '../src/project-tasks.ts'

export async function projectTaskContext(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
  const sections = event.systemPromptOptions?.sections
  if (!sections)
    return
  delete sections.pi_init_project_tasks
  if (!ctx.isProjectTrusted() || !ctx.cwd)
    return
  const found = await findProjectTasks(ctx.cwd)
  if (!found || !ctx.isProjectTrusted())
    return
  // Only paths assembled from fixed layouts and allowlisted names reach the model.
  const names = found.names.length ? '其中声明了 ' + found.names.join('、') + '。' : ''
  sections.pi_init_project_tasks = `在 ${found.source} 发现 mise 任务配置。${names}用户指令和项目明确约定优先。`
    + '需要执行工程任务时，先核对配置，必要且获准时用 mise tasks 查看可用任务，优先用 mise run <任务名>。'
    + '按定义核对副作用，缺少任务时沿用项目原命令。不要自动信任配置、安装工具或绕过权限限制。'
    + '增量验证不得调用会跑全量的 test 或 check。确认筛选参数能传给运行器，否则改用项目允许的定向命令。无法限定范围就说明限制，不自动改跑全量。'
}
