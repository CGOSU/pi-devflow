import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { basename, isAbsolute, relative } from 'node:path'
import { isExecutionBlockedState, isWorkflowUnfinished, type ExtensionRuntimeState } from './runtime-state.ts'

const firstUse = 'Pi 当前未发现 skill-config。先核对已有安装、排除项和本地指南。已有副本可用 pi --skill <目录> 加载。确认缺失且获准后才运行 pi install git:github.com/CGOSU/pi-skill-config，重载后重新检查。'
const syncRequest = '请使用 skill-config 和 references/sync.md 核对以下本地差异。只读检查项目的 mise 任务，确认没有适用配置或文件任务时才提议创建配置。复用现有资源，只处理必需或与当前任务相关的条目。先核实版本、启用状态和归属，列出计划。此请求不授权修改项目、安装、更新、启用扩展或卸载。需要变更时先取得对应授权，验证后再记录本次实际安装的项目项。清单删除默认保留原件。'

export const skillSetupItems = [
  { value: 'project', label: '配置项目', description: '整理 dev、build 和手填配置，补齐 AI 检查任务，安装或更新适用的 Skill' },
  { value: 'machine', label: '配置本机', description: '为当前用户安装、更新并启用通用 Skill 和扩展。扩展可执行代码' },
] as const

function notify(ctx: ExtensionContext, text: string) {
  if (ctx.mode === 'print' || ctx.mode === 'json')
    process.stderr.write(text + '\n')
  else
    ctx.ui.notify(text, 'info')
}

export function registerSkillReview(pi: ExtensionAPI, state: ExtensionRuntimeState) {
  let preview: string | undefined
  function findGuide(ctx: ExtensionContext) {
    if (!ctx.isProjectTrusted())
      throw new Error('项目未受信任')
    const commands = pi.getCommands()
    const guides = commands.filter(item => item.name === 'skill:skill-config')
    if (!guides.length)
      return
    const { path, scope } = guides[0].sourceInfo
    if (guides.length !== 1 || guides[0].source !== 'skill' || !isAbsolute(path) || basename(path) !== 'SKILL.md')
      throw new Error('无法确认指南入口')
    return { path, scope, commands }
  }

  function ready(ctx: ExtensionCommandContext, request: 'setup' | 'sync') {
    // A fresh Pi session can require role confirmation before its first tool call.
    // An explicit Skill request may start that turn without clearing the tool guard.
    const blocked = isExecutionBlockedState(request === 'setup' ? { ...state, roleRecoveryPending: false } : state)
    if (ctx.mode !== 'tui' || !ctx.isIdle() || ctx.hasPendingMessages()
      || state.agentRunActive || blocked || isWorkflowUnfinished(state.workflowState)) {
      notify(ctx, '配置和同步需要空闲的交互会话。请先处理正在执行、暂停或待恢复的任务。')
      return false
    }
    return true
  }

  async function setup(item: typeof skillSetupItems[number], ctx: ExtensionCommandContext) {
    if (!ctx.isProjectTrusted())
      return notify(ctx, '请在受信任的项目中使用 skill-config。')
    try {
      const guide = findGuide(ctx)
      if (!guide)
        return notify(ctx, firstUse)
      if (item.value === 'machine' && guide.scope !== 'user')
        return notify(ctx, '配置本机需要用户级的 skill-config。请核对 Pi 加载的指南来源。')
      const { readSkillGuide } = await import('../src/skill-review.ts')
      await readSkillGuide(guide.path)
      if (!ctx.isProjectTrusted() || !ready(ctx, 'setup'))
        return
      preview = undefined
      const request = item.value === 'project' ? '配置项目并配置 mise' : item.label
      pi.sendUserMessage(`/skill:skill-config ${request}`, { expandPromptTemplates: true })
    }
    catch {
      notify(ctx, '无法调用 skill-config。请核对指南入口和清单，重载后重试。')
    }
  }

  async function inspect(ctx: ExtensionContext) {
    const guide = findGuide(ctx)
    if (!guide)
      return
    const skills = guide.commands.filter(item => item.source === 'skill')
    const { reviewSkills } = await import('../src/skill-review.ts')
    return reviewSkills(ctx.cwd, getAgentDir(), guide.path, skills.map(item => item.name.slice(6)))
  }

  pi.on('session_start', async (_event, ctx) => {
    preview = undefined
    if (ctx.mode !== 'tui' || !ctx.isProjectTrusted())
      return
    try {
      const review = await inspect(ctx)
      if (review?.changed && ctx.isProjectTrusted())
        notify(ctx, 'skill-config 有待核对的项目资源。用 /devflow skills 查看差异，启动检查不会执行安装。')
    }
    catch {
      if (ctx.isProjectTrusted())
        notify(ctx, '无法比对 skill-config，已保留现有状态。请确认指南含 references/catalog.json，再核对项目清单和 Pi 设置。')
    }
  })

  async function reviewCommand(action: string, ctx: ExtensionCommandContext) {
    if (!['', 'ack', 'sync'].includes(action))
      return notify(ctx, '用法 /devflow skills [sync|ack]')
    if (!ctx.isProjectTrusted())
      return notify(ctx, '仅在受信任的项目中检查 skill-config。')
    try {
      const review = await inspect(ctx)
      if (!ctx.isProjectTrusted())
        return
      if (action === 'sync' && !ready(ctx, 'sync'))
        return
      if (!review) {
        preview = undefined
        notify(ctx, firstUse)
        if (action === 'sync')
          pi.sendUserMessage(firstUse + '请按此顺序核查并报告，安装前先征求我的授权。')
        return
      }
      if (action === 'ack' && preview === review.token) {
        const { acknowledgeSkills } = await import('../src/skill-review.ts')
        await acknowledgeSkills(review, () => ctx.isProjectTrusted())
        preview = undefined
        return notify(ctx, '已记录当前清单的审阅基准，未变更任何安装。')
      }
      const target = relative(ctx.cwd, review.directory) || '.'
      const report = `目标目录 ${target}\n${review.lines()}`
      notify(ctx, report + '\n用 /devflow skills sync 请求 Agent 核查。审阅后用 /devflow skills ack 确认当前版本。')
      preview = review.token
      if (action === 'sync')
        pi.sendUserMessage(syncRequest + '\n' + report)
    }
    catch {
      preview = undefined
      notify(ctx, '未完成清单操作。请核对指南的 references/catalog.json、项目清单、安装记录、Pi 设置和基准目录权限，重新查看差异。')
    }
  }

  return { setup, reviewCommand }
}
