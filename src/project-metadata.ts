import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { findProjectTasks } from './project-tasks.ts'
import { isRecord } from './value-guards.ts'

async function inferPackageManager(target: string, declaration: unknown) {
  const declared = typeof declaration === 'string' ? declaration.split('@')[0]?.trim() : undefined
  if (declared)
    return /^[a-zA-Z0-9_-]+$/.test(declared) ? declared : undefined

  const managers = new Set<string>()
  for (const [file, manager] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm'],
  ]) {
    const marker = await stat(join(target, file)).catch(() => undefined)
    if (marker?.isFile())
      managers.add(manager)
  }
  return managers.size > 1 ? undefined : managers.values().next().value ?? 'pnpm'
}

export async function readProjectMetadata(absoluteTarget: string) {
  let packageJson: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(join(absoluteTarget, 'package.json'), 'utf8'))
    if (isRecord(parsed))
      packageJson = parsed
  }
  catch {
    // package.json is optional; directory-name defaults still make quick init useful.
  }

  const scripts = isRecord(packageJson.scripts) ? packageJson.scripts : {}
  const packageManager = await inferPackageManager(absoluteTarget, packageJson.packageManager)
  const miseTasks = await findProjectTasks(absoluteTarget)
  function command(name: string) {
    if (miseTasks?.names.includes(name))
      return `mise run ${name}`
    if (!packageManager || typeof scripts[name] !== 'string' || !scripts[name].trim())
      return undefined
    const runner = packageManager === 'npm' && name !== 'test' ? 'npm run' : packageManager
    return `${runner} ${name}`
  }
  function commands(names: string[]) {
    return names.map(command).filter(value => value !== undefined)
  }
  const inferredName = basename(absoluteTarget)
  return {
    projectName: typeof packageJson.name === 'string' && packageJson.name.trim()
      ? packageJson.name.trim()
      : inferredName,
    description:
      typeof packageJson.description === 'string' && packageJson.description.trim()
        ? packageJson.description.trim()
        : undefined,
    dailyCommands: commands(['dev', 'build'].filter(name => !miseTasks?.hidden.includes(name))),
    formatCommands: commands(['fmt', 'fix']),
    testCommand: command('test'),
    checkCommands: commands(['lint', 'typecheck', 'check:changed', 'check']),
  }
}
