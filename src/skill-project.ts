import { createHash } from 'node:crypto'
import { constants, lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import type { CatalogTarget } from './skill-catalog.ts'
import { isRecord } from './value-guards.ts'

const maxBytes = 256 * 1024
const manifests = ['package.json', 'go.mod', 'Cargo.toml'] as const

async function statEntry(path: string) {
  try {
    return await lstat(path)
  }
  catch (error) {
    if (isRecord(error) && error.code === 'ENOENT')
      return
    throw error
  }
}

async function directories(cwd: string) {
  const dirs = []
  for (let dir = cwd; dir !== homedir() && dir !== dirname(dir); dir = dirname(dir)) {
    const info = await lstat(dir)
    if (dirs.length && info.isSymbolicLink())
      break
    if (dirs.length >= 32 || !info.isDirectory())
      throw new Error('无法确定项目边界')
    dirs.push(dir)
    if (await statEntry(join(dir, '.git')))
      return dirs
  }
  return dirs.slice(0, 1)
}

export async function readLocalManifest(path: string, limit = maxBytes) {
  const parent = await statEntry(dirname(path))
  if (!parent)
    return
  if (!parent.isDirectory())
    throw new Error('清单所在目录无效或为符号链接')
  const info = await statEntry(path)
  if (!info)
    return
  if (!info.isFile() || !Number.isSafeInteger(limit) || info.size > limit)
    throw new Error('清单不是普通文件或超出大小限制')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat()
    if (!opened.isFile() || info.ino !== opened.ino || info.dev !== opened.dev)
      throw new Error('清单已变化')
    const { bytesRead, buffer } = await file.read(Buffer.alloc(info.size + 1))
    if (bytesRead !== info.size)
      throw new Error('清单已变化')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
  }
  finally {
    await file.close()
  }
}

const jsGroups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

async function hasJsFiles(dir: string) {
  for (const path of [dir, join(dir, 'src')]) {
    if (!(await statEntry(path))?.isDirectory())
      continue
    let count = 0
    for await (const entry of await opendir(path)) {
      if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
        return true
      if (++count >= 256)
        throw new Error('目录过大，无法排除工程文件')
    }
  }
  return false
}

async function jsProject(dir: string, content: string) {
  const pkg: unknown = JSON.parse(content)
  if (!isRecord(pkg))
    throw new Error('项目清单格式无效')
  const dependencies = manifestDependencies(pkg, 'ts-js')
  const guide = isRecord(pkg.pi) && Array.isArray(pkg.pi.skills) && pkg.pi.skills.length > 0
  if (isRecord(pkg.pi) && Array.isArray(pkg.pi.skills) && pkg.pi.skills.some(path => typeof path !== 'string' || !path.trim()))
    throw new Error('Pi 指南路径无效')
  const active = !guide || dependencies.length > 0
    || ['scripts', 'main', 'bin', 'exports', 'module', 'types', 'workspaces'].some(key => key in pkg)
    || await hasJsFiles(dir)
  const groups = jsGroups.map((key) => {
    const group = pkg[key]
    return isRecord(group) ? Object.keys(group).sort().map(name => [name, group[name]]) : []
  })
  return { dependencies, active, groups }
}

function manifestDependencies(manifest: unknown, language: 'rust' | 'ts-js') {
  if (!isRecord(manifest))
    throw new Error('项目清单格式无效')
  const keys = language === 'rust'
    ? ['dependencies', 'dev-dependencies', 'build-dependencies']
    : jsGroups
  const names = new Set<string>()
  for (const key of keys) {
    const entries = manifest[key]
    if (entries === undefined)
      continue
    if (!isRecord(entries))
      throw new Error('依赖声明格式无效')
    for (const [name, value] of Object.entries(entries)) {
      if (typeof value === 'string')
        names.add(name)
      else if (language === 'rust' && isRecord(value))
        names.add(typeof value.package === 'string' ? value.package : name)
      else
        throw new Error('依赖声明格式无效')
    }
  }
  return [...names].sort()
}

function goDependencies(content: string) {
  const names = new Set<string>()
  let module = false
  let block = ''
  for (const raw of content.split('\n')) {
    const [code, comment] = raw.split('//', 2)
    const words = code.trim().split(/\s+/)
    if (!words[0])
      continue
    if (block && words[0] === ')') {
      block = ''
      continue
    }
    const directive = block || words.shift()
    if (!block && directive && words[0] === '(') {
      block = directive
      continue
    }
    if (directive === 'module')
      module = words.length === 1
    if (directive === 'require') {
      if (words.length !== 2)
        throw new Error('Go 依赖声明格式无效')
      if (!comment?.trim().startsWith('indirect'))
        names.add(words[0].replace(/^"(.*)"$/, '$1'))
    }
  }
  if (!module || block)
    throw new Error('Go 模块清单不完整')
  return [...names].sort()
}

function target(file: 'go.mod' | 'Cargo.toml', content: string): CatalogTarget | undefined {
  if (file === 'go.mod')
    return { language: 'go', dependencies: goDependencies(content) }
  const cargo = parse(content)
  if (cargo.package === undefined && isRecord(cargo.workspace))
    return // A virtual workspace does not opt every member into its shared dependencies.
  if (!isRecord(cargo.package) || typeof cargo.package.name !== 'string')
    throw new Error('Cargo 包清单不完整')
  return { language: 'rust', dependencies: manifestDependencies(cargo, 'rust') }
}

export async function detectSkillProject(cwd: string) {
  const hash = createHash('sha256')
  const preview = createHash('sha256')
  const targets: CatalogTarget[] = []
  let directory = resolve(cwd)
  try {
    for (const dir of await directories(directory)) {
      const contents = await Promise.all(manifests.map(name => readLocalManifest(join(dir, name))))
      directory = dir
      if (contents.every(content => content === undefined))
        continue
      preview.update(JSON.stringify(contents))
      for (const [index, content] of contents.entries()) {
        if (content === undefined)
          continue
        const file = manifests[index]
        if (file === 'package.json') {
          const { dependencies, active, groups } = await jsProject(dir, content)
          if (active)
            targets.push({ language: 'ts-js', dependencies })
          // Only the reminder uses normalized inputs. Confirmation binds to the exact preview.
          contents[index] = JSON.stringify([active, groups])
          continue
        }
        const item = target(file, content)
        if (item)
          targets.push(item)
      }
      hash.update(JSON.stringify(contents))
      break
    }
  }
  catch {
    // Unknown input must never be interpreted as a removed dependency.
    throw new Error('无法可靠识别子项目或依赖，请检查清单和目录后重试。')
  }
  return { directory, targets, fingerprint: hash.digest('hex'), previewHash: preview.digest('hex') }
}
