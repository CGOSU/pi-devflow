import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { diffCatalog, matchCatalog, MAX_CATALOG_BYTES, parseCatalog, resourceStatus, type CatalogResource } from './skill-catalog.ts'
import { detectSkillProject, readLocalManifest } from './skill-project.ts'
import { isRecord } from './value-guards.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function resourceSettings(dir?: string) {
  const raw = dir ? await readLocalManifest(join(dir, 'settings.json')) : undefined
  const settings: unknown = raw === undefined ? {} : JSON.parse(raw)
  if (!isRecord(settings) || (settings.packages !== undefined && !Array.isArray(settings.packages)))
    throw new Error('无法识别 Pi 包设置')
  const packages = settings.packages ?? []
  const sources = packages.map((pkg: unknown) => {
    const source = isRecord(pkg) ? pkg.source : pkg
    if (typeof source !== 'string')
      throw new Error('无法识别 Pi 包来源')
    return source
  })
  return { sources, fingerprint: hash(JSON.stringify([packages, settings.skills, settings.extensions])) }
}

// Project records are hints only. Never use them as paths to write, load, or remove.
function installedIds(raw: string | undefined) {
  const ids = new Set<string>()
  if (raw === undefined)
    return ids
  const ledger: unknown = JSON.parse(raw)
  if (!isRecord(ledger) || ledger.version !== 1 || !Array.isArray(ledger.installed))
    throw new Error('项目安装记录无效')
  for (const item of ledger.installed) {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(item.id)
      || !['source', 'name', 'location', 'revision'].every(key => typeof item[key] === 'string' && item[key])
      || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest))
      throw new Error('项目安装记录无效')
    ids.add(item.id)
  }
  return ids
}

function parseBaseline(raw: string) {
  const value: unknown = JSON.parse(raw)
  if (!isRecord(value) || value.version !== 1 || typeof value.fingerprint !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.fingerprint))
    throw new Error('清单基准无效')
  return { fingerprint: value.fingerprint, resources: parseCatalog(JSON.stringify({ version: 1, resources: value.resources })).resources }
}

const statusLabels = {
  reuse: '优先复用，核对具体项与版本',
  pinned: '项目已固定，核对归属与启用情况，保留原件',
  configured: '已登记，核对启用情况，不重装',
  conflict: '来源或版本待核对，保留原件',
  missing: '未匹配到来源或名称，先核查本地路径和禁用项',
}

function describe(item: CatalogResource) {
  return [item.source, item.kind, item.language ?? '通用', item.dependency, item.required ? '必需' : '可选', item.names?.join(', ')].filter(Boolean).join(' · ')
}

export async function readSkillGuide(guideFile: string) {
  const guide = await readLocalManifest(guideFile)
  if (!guide?.trim())
    throw new Error('指南入口已失效')
  const raw = await readLocalManifest(join(dirname(guideFile), 'references', 'catalog.json'))
  if (raw === undefined)
    throw new Error('指南缺少 references/catalog.json')
  return { guide, raw, catalog: parseCatalog(raw) }
}

export async function reviewSkills(cwd: string, agentDir: string, guideFile: string, names: string[]) {
  const { guide, raw, catalog } = await readSkillGuide(guideFile)
  const { directory, targets, fingerprint: projectHash, previewHash } = await detectSkillProject(cwd)
  const path = join(agentDir, 'devflow-skills', hash(directory) + '.json')
  const [baseline, ledger, personal, project, local] = await Promise.all([
    readLocalManifest(path, MAX_CATALOG_BYTES + 1024),
    readLocalManifest(join(directory, '.pi', 'skill-config.installed.json')),
    resourceSettings(agentDir),
    resourceSettings(join(directory, '.pi')),
    resourceSettings(cwd === directory ? undefined : join(cwd, '.pi')),
  ])
  const previous = baseline === undefined ? undefined : parseBaseline(baseline)
  const owned = installedIds(ledger)
  const resources = matchCatalog(catalog, targets)
  const projectSources = [...project.sources, ...local.sources]
  const active = new Set(catalog.resources.map(item => item.id))
  const unlisted = [...owned].filter(id => !active.has(id))
  const fingerprint = hash(JSON.stringify([
    projectHash,
    guide,
    resources,
    unlisted,
    ledger,
    names.slice().sort(),
    personal.fingerprint,
    project.fingerprint,
    local.fingerprint,
  ]))
  const snapshot = JSON.stringify({ version: 1, fingerprint, resources })
  const changed = previous?.fingerprint !== fingerprint
  const lines = () => {
    const diff = diffCatalog(previous?.resources ?? [], resources)
    const result = [previous ? (changed ? '本地清单、项目或可见资源有变化' : '与上次确认一致') : '首次检查，尚无比对基准']
    const added = new Set(diff.added.map(item => item.id))
    for (const item of resources) {
      const status = item.kind === 'extension' && item.id === 'pi-devflow'
        ? '当前会话已加载，核对来源与版本，不重装'
        : statusLabels[resourceStatus(item, names, personal.sources, projectSources)]
      result.push(`${added.has(item.id) ? '新增 ' : ''}${item.id} · ${describe(item)} · ${status}${owned.has(item.id) ? ' · 项目有安装记录' : ''}`)
    }
    for (const { before, after } of diff.changed)
      result.push(`变更 ${after.id} · ${describe(before)} → ${describe(after)}`)
    for (const item of diff.removed)
      result.push(`${active.has(item.id) ? '不再匹配' : '清单移除'} ${item.id} · ${item.source} · 停止推荐，保留已安装资源`)
    for (const id of unlisted)
      result.push(`待核查 ${id} · 清单已移除，项目有安装记录。核实归属、完整性与独享条件后才可提议卸载。`)
    return result.join('\n')
  }
  return { directory, path, snapshot, baseline, changed, lines, token: hash(JSON.stringify([path, baseline, snapshot, guideFile, raw, previewHash])) }
}

export async function acknowledgeSkills(review: Awaited<ReturnType<typeof reviewSkills>>, stillTrusted: () => boolean) {
  if (!review.changed)
    return
  const dir = dirname(review.path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory())
    throw new Error('无法写入清单基准目录')
  const tmp = join(dir, randomUUID() + '.tmp')
  try {
    await writeFile(tmp, review.snapshot, { flag: 'wx', mode: 0o600 })
    if (await readLocalManifest(review.path, MAX_CATALOG_BYTES + 1024) !== review.baseline || !stillTrusted())
      throw new Error('清单基准或项目信任已变化')
    await rename(tmp, review.path)
  }
  finally {
    await rm(tmp, { force: true })
  }
}
