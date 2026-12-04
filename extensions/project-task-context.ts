import type { BeforeAgentStartEvent, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { lstat, opendir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { recordOrEmpty } from '../src/value-guards.ts'

const commonTasks = ['fmt', 'lint', 'fix', 'typecheck', 'test', 'check', 'build']
const maxConfigBytes = 256 * 1024
const layouts = [
  { folder: '', configs: ['mise.toml', '.mise.toml'], tasks: ['mise-tasks', '.mise-tasks'] },
  { folder: '.mise', configs: ['config.toml'], tasks: ['tasks'] },
  { folder: 'mise', configs: ['config.toml'], tasks: ['tasks'] },
  { folder: '.config', configs: ['mise.toml'], tasks: [] },
  { folder: '.config/mise', configs: ['config.toml', 'mise.toml'], tasks: ['tasks'] },
]

async function entry(path: string) {
  return lstat(path).catch(() => undefined)
}

// Inspect ancestors only inside the nearest Git worktree. Never use a global
// config or a neighbouring project's tasks as evidence about the current cwd.
async function projectDirectories(cwd: string) {
  const folders = []
  for (let dir = resolve(cwd); dir !== homedir() && dir !== dirname(dir); dir = dirname(dir)) {
    folders.push(dir)
    if (await entry(join(dir, '.git')))
      return folders
  }
  return folders.slice(0, 1)
}

async function declaredTasks(file: string) {
  const info = await entry(file)
  if (!info?.isFile() || info.size > maxConfigBytes)
    return
  try {
    const config = parse(await readFile(file, 'utf8'))
    const tasks = recordOrEmpty(config.tasks)
    if (Object.keys(tasks).length)
      return commonTasks.filter(name => Object.hasOwn(tasks, name))
    const includes = recordOrEmpty(config.task_config).includes
    if (Array.isArray(includes) && includes.length)
      return []
  }
  catch {
    // An unreadable or partially edited config must not interrupt a Pi run.
  }
}

async function hasTaskFiles(path: string) {
  if (!(await entry(path))?.isDirectory())
    return false
  try {
    for await (const child of await opendir(path)) {
      if (!child.name.startsWith('.') && (child.isDirectory() || child.isFile()))
        return true
    }
  }
  catch {
    return false
  }
  return false
}

async function findProjectTasks(cwd: string) {
  const directories = await projectDirectories(cwd)
  for (const [depth, dir] of directories.entries()) {
    const skipped = new Set<string>()
    for (const { folder, configs, tasks } of layouts) {
      const base = join(dir, folder)
      if (folder && (skipped.has(dirname(folder)) || !(await entry(base))?.isDirectory())) {
        skipped.add(folder)
        continue
      }
      const prefix = '../'.repeat(depth) + (folder ? folder + '/' : '')
      for (const file of configs) {
        const names = await declaredTasks(join(base, file))
        if (names)
          return { source: prefix + file, names }
      }
      for (const name of tasks) {
        if (await hasTaskFiles(join(base, name)))
          return { source: prefix + name + '/', names: [] }
      }
    }
  }
}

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
