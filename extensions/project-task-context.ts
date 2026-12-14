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
  // 只向模型提供预设布局和常用任务名，省略自定义引用路径、脚本和变量。
  const visible = found.names.filter(name => !found.hidden.includes(name))
  const names = visible.length ? '其中声明了 ' + visible.join('、') + '。' : ''
  const hidden = found.hidden.length ? '隐藏任务有 ' + found.hidden.join('、') + '。' : ''
  const changed = found.names.includes('check:changed') ? '优先核对 check:changed 的范围，支持预览时先预览。' : ''
  sections.pi_init_project_tasks = `在 ${found.source} 发现 mise 任务配置。${names}${hidden}用户指令和项目明确约定优先。`
    + '先核对任务定义与副作用。确认配置受信任且获准执行时，用 mise tasks --hidden 核对清单，优先用 mise run <任务名>，缺项沿用项目原命令。不要自动授信或安装工具。'
    + '代码改动后由 AI 主动按范围格式化、运行适用的 lint、类型检查和受影响测试，修复后复验。fmt 和 fix 只传本次可写路径，提交前核对结果。'
    + changed + '增量验证不得调用会跑全量的 test 或 check。确保筛选传到运行器，不能限定时改用项目允许的定向命令或说明缺口，不自动扩大范围。'
}
