import { lstat, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { readLocalManifest } from './skill-project.ts'
import { isUnknownArray, recordOrEmpty } from './value-guards.ts'

const commonTasks = [
  'dev',
  'build',
  'fmt',
  'lint',
  'fix',
  'typecheck',
  'test',
  'check',
  'check:changed',
  'fmt:api',
  'lint:api',
  'fix:api',
  'test:api',
  'check:api',
  'check:frontend',
  'test:integration',
  'test:contract',
  'test:e2e',
]
const maxIncludes = 16
const maxPathDepth = 8
const maxDirectoryEntries = 128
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

// 仅在最近的 Git 工作树内查找上级配置，避免将全局配置或相邻项目当作当前项目。
async function projectDirectories(cwd: string) {
  const folders = []
  for (let dir = resolve(cwd); dir !== homedir() && dir !== dirname(dir); dir = dirname(dir)) {
    if (!(await entry(dir))?.isDirectory())
      break
    folders.push(dir)
    if (await entry(join(dir, '.git')))
      return folders
  }
  return folders.slice(0, 1)
}

async function readConfig(file: string) {
  try {
    const text = await readLocalManifest(file)
    if (text !== undefined)
      return parse(text)
  }
  catch {
    // 任务提示可缺省，配置损坏、超限或在读取期间变化均不应打断会话。
  }
}

function addDeclarations(tasks: Map<string, boolean>, declarations: Record<string, unknown>) {
  for (const name of commonTasks) {
    if (Object.hasOwn(declarations, name))
      tasks.set(name, tasks.get(name) || recordOrEmpty(declarations[name]).hide === true)
  }
}

async function collectFileTasks(path: string, tasks: Map<string, boolean>) {
  if (!(await entry(path))?.isDirectory() || await entry(join(path, '.git')))
    return false
  let found = false
  let count = 0
  try {
    for await (const child of await opendir(path)) {
      if (++count > maxDirectoryEntries)
        break
      if (child.name.startsWith('.') || !(child.isDirectory() || child.isFile()))
        continue
      found = true
      if (!child.isFile() || !commonTasks.includes(child.name) || tasks.has(child.name))
        continue
      const info = await entry(join(path, child.name))
      if (info?.isFile() && (info.mode & 0o111) !== 0)
        tasks.set(child.name, false)
    }
  }
  catch {
    return false
  }
  return found
}

// 仅接受静态相对路径。逐段检查，不展开模板、通配符或跨仓库的链接。
async function includeTasks(root: string, include: unknown, tasks: Map<string, boolean>) {
  if (typeof include !== 'string' || include.length > 512)
    return
  const parts = include.replace(/^\.\//, '').replace(/\/$/, '').split('/')
  if (parts.length > maxPathDepth || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.{1,2}$|^\.git$/i.test(part)))
    return

  let base = root
  for (const part of parts.slice(0, -1)) {
    base = join(base, part)
    if (!(await entry(base))?.isDirectory() || await entry(join(base, '.git')))
      return
  }
  const path = join(root, ...parts)
  // 独立任务 TOML 直接以任务名作为顶层键，不递归读取其中的 includes。
  if (path.endsWith('.toml'))
    addDeclarations(tasks, await readConfig(path) ?? {})
  else
    await collectFileTasks(path, tasks)
}

function taskSummary(source: string, tasks: Map<string, boolean>) {
  const names = commonTasks.filter(name => tasks.has(name))
  return { source, names, hidden: names.filter(name => tasks.get(name)) }
}

async function directoryTasks(dir: string, relative: string) {
  const skipped = new Set<string>()
  const tasks = new Map<string, boolean>()
  const defaults = []
  let source: string | undefined
  for (const { folder, configs, tasks: folders } of layouts) {
    const base = join(dir, folder)
    if (folder && (skipped.has(dirname(folder)) || !(await entry(base))?.isDirectory() || await entry(join(base, '.git')))) {
      skipped.add(folder)
      continue
    }
    const prefix = relative + (folder ? folder + '/' : '')
    for (const name of folders)
      defaults.push({ path: join(base, name), source: prefix + name + '/' })
    if (source)
      continue
    for (const file of configs) {
      const config = await readConfig(join(base, file))
      if (!config)
        continue
      const declarations = recordOrEmpty(config.tasks)
      const includes = recordOrEmpty(config.task_config).includes
      if (!Object.keys(declarations).length) {
        if (!isUnknownArray(includes))
          continue
        if (!includes.length)
          return
      }
      source = prefix + file
      addDeclarations(tasks, declarations)
      if (!isUnknownArray(includes))
        break
      // 显式 includes 替换默认目录。嵌套的 mise.toml 与同目录的 config.toml 使用不同的相对路径基准。
      const root = folder === '.config/mise' && file === 'mise.toml' ? base : dir
      for (const path of new Set(includes.slice(0, maxIncludes)))
        await includeTasks(root, path, tasks)
      return taskSummary(source, tasks)
    }
  }
  for (const item of defaults) {
    if (await collectFileTasks(item.path, tasks))
      source ??= item.source
  }
  if (source)
    return taskSummary(source, tasks)
}

export async function findProjectTasks(cwd: string) {
  const directories = await projectDirectories(cwd)
  for (const [depth, dir] of directories.entries()) {
    const found = await directoryTasks(dir, '../'.repeat(depth))
    if (found)
      return found
  }
}
