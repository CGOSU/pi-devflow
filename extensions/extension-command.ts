import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { textOf, type ExtensionRuntimeState } from './runtime-state.ts'
import type { createRoleRuntime } from './role/role-runtime.ts'
import type { createWorkflowActions } from './workflow/workflow-actions.ts'
import type { createWorkflowUserControl } from './workflow/workflow-user-control.ts'
import type { createSessionHandoff } from './session/session-handoff-runtime.ts'
import type { createDiagnosticControls } from './diagnostics/diagnostic-controls.ts'
import type { createHandoffDiagnostics } from './diagnostics/handoff-diagnostics.ts'
import { registerSkillReview } from './skill-config.ts'

type ControlCenter = ReturnType<typeof import('./control-center.ts').createControlCenter>
type ScaffoldRuntime = typeof import('./scaffold-runtime.ts')

export function registerExtensionCommand(pi: ExtensionAPI, runtimeState: ExtensionRuntimeState, dependencies: {
  roleRuntime: ReturnType<typeof createRoleRuntime>
  workflowActions: Pick<ReturnType<typeof createWorkflowActions>, 'workflowCommand'>
  userControl: Pick<ReturnType<typeof createWorkflowUserControl>, 'suspend'>
  sessionHandoff: Pick<ReturnType<typeof createSessionHandoff>, 'fresh'>
  loadScaffoldRuntime: () => Promise<ScaffoldRuntime>
  diagnosticsCommand: ReturnType<typeof createDiagnosticControls>['command']
  trace: ReturnType<typeof createHandoffDiagnostics>['trace']
}) {
  const { roleRuntime, workflowActions, userControl, sessionHandoff, loadScaffoldRuntime, diagnosticsCommand, trace } = dependencies
  const skills = registerSkillReview(pi, runtimeState)
  let controlCenterPromise: Promise<ControlCenter> | undefined
  function loadControlCenter() {
    return controlCenterPromise ??= import('./control-center.ts').then(({ createControlCenter }) =>
      createControlCenter({
        state: runtimeState,
        roleRuntime,
        quickInit: async (targetDir, ctx) => (await loadScaffoldRuntime()).quickInit(targetDir, ctx),
        advancedInit: async (targetDir, ctx) => (await loadScaffoldRuntime()).advancedInit(targetDir, ctx),
        getThinkingLevel: () => pi.getThinkingLevel(),
        workflowCommand: workflowActions.workflowCommand,
        diagnosticsCommand,
        skills,
      }),
    )
  }

  const actions = ['init', 'advanced', 'config', 'save', 'role', 'workflow', 'fresh', 'diagnostics', 'skills']
  const usage = `用法：/devflow [${actions.join('|')}] [参数]`
  pi.registerCommand('devflow', {
    description: '打开 Pi DevFlow 控制中心，管理角色、模型和任务工作流，按需初始化项目',
    getArgumentCompletions: (prefix) => {
      const tokens = prefix.trim().split(/\s+/).filter(Boolean)
      if (tokens.length <= 1 && !prefix.endsWith(' ')) {
        const matches = actions.filter(value => value.startsWith(tokens[0] ?? ''))
        return matches.length > 0 ? matches.map(value => ({ value, label: value })) : null
      }
      const action = tokens[0]
      const values = action === 'role'
        ? runtimeState.configuredRoleNames
        : action === 'config'
          ? [...runtimeState.configuredRoleNames, 'workflow']
          : action === 'workflow'
            ? ['status', 'acknowledge', 'resume', 'retry', 'cancel', 'fresh', 'stop']
            : action === 'skills' ? ['sync', 'ack'] : []
      const partial = prefix.endsWith(' ') ? '' : tokens.at(-1) ?? ''
      const matches = values.filter(value => value.startsWith(partial))
      return matches.length > 0 ? matches.map(value => ({ value, label: value })) : null
    },
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      const action = tokens.shift()
      try {
        if (!action) {
          if (ctx.mode === 'tui')
            await (await loadControlCenter()).showControlCenter(ctx)
          else if (ctx.mode === 'print' || ctx.mode === 'json')
            process.stderr.write(`${usage}\n`)
          else
            ctx.ui.notify(usage, 'info')
          return
        }
        if (action === 'skills') {
          await skills.reviewCommand(tokens.join(' '), ctx)
          return
        }
        if (action === 'fresh') {
          if (tokens.length) {
            ctx.ui.notify('用法：/devflow fresh', 'error')
            return
          }
          await sessionHandoff.fresh(ctx)
          return
        }
        if (action === 'init') {
          await (await loadScaffoldRuntime()).quickInit(tokens.join(' ') || '.', ctx)
          return
        }
        if (action === 'advanced') {
          await (await loadScaffoldRuntime()).advancedInit(tokens.join(' ') || '.', ctx)
          return
        }
        if (action === 'config') {
          const center = await loadControlCenter()
          if (tokens[0])
            await center.configureRole(tokens[0], ctx)
          else await center.configureRoleCenter(ctx)
          return
        }
        if (action === 'save') {
          const result = await roleRuntime.saveRoleConfig(ctx)
          ctx.ui.notify(result.message, result.ok ? 'info' : 'error')
          return
        }
        if (action === 'role') {
          await (await loadControlCenter()).switchRole(tokens[0], ctx)
          return
        }
        if (action === 'diagnostics') {
          await diagnosticsCommand(tokens.join(' ') || 'menu', ctx)
          return
        }
        if (action === 'workflow') {
          const workflowAction = tokens.shift()
          if (workflowAction === 'fresh') {
            if (tokens.length) {
              ctx.ui.notify('用法：/devflow workflow fresh', 'error')
              return
            }
            await workflowActions.workflowCommand('fresh', undefined, ctx)
            return
          }
          if (workflowAction === 'stop') {
            userControl.suspend(ctx, 'user-command')
            ctx.ui.notify('自动续跑已停止；未完成、取消或重试任务。', 'info')
            return
          }

          await workflowActions.workflowCommand(workflowAction, tokens.shift(), ctx, tokens.includes('--confirm-unknown-outcome'))
          return
        }
        ctx.ui.notify(usage, 'error')
      }
      catch (error) {
        trace(ctx, 'pi-init.command_failed')
        ctx.ui.notify(textOf(error), 'error')
      }
    },
  })
}
