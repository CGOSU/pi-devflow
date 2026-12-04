import { lstat, opendir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { recordOrEmpty } from './value-guards.ts'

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

export async function findProjectTasks(cwd: string) {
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
