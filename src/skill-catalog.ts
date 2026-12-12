import { isRecord, isStringMember } from './value-guards.ts'

const languages = ['go', 'ts-js', 'rust'] as const

export type CatalogLanguage = typeof languages[number]
export interface CatalogTarget {
  language: CatalogLanguage
  dependencies: readonly string[]
}
export interface CatalogResource {
  id: string
  kind: 'skill' | 'extension'
  source: string
  language?: CatalogLanguage
  dependency?: string
  required?: boolean
  names?: string[]
}
export interface Catalog {
  version: 1
  resources: CatalogResource[]
}

export const MAX_CATALOG_BYTES = 256 * 1024
const fields = new Set(['id', 'kind', 'source', 'language', 'dependency', 'required', 'names'])
const gitSource = /^git:github\.com\/([\w-]+\/[\w.-]+)(?:@([\w./-]+))?$/
const npmSource = /^(npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([a-zA-Z0-9][a-zA-Z0-9.+-]*))?$/

function validPath(value: string) {
  return !value.includes('..') && value.split('/').every(part =>
    /^[a-zA-Z0-9_][\w.-]*$/.test(part) && !part.endsWith('.'))
}

// Preserve case-sensitive refs even when the repository name changes.
function sourceIdentity(source: string) {
  if (source.length > 512)
    return
  const git = gitSource.exec(source)
  if (git) {
    let path = git[1].toLowerCase().replace(/\.git$/, '')
    if (!validPath(path) || (git[2] && !validPath(git[2])))
      return
    if (path === 'cgosu/pi-init')
      path = 'cgosu/pi-devflow'
    return { name: 'git:github.com/' + path, ref: git[2] }
  }
  const npm = npmSource.exec(source)
  if (npm && !source.includes('..'))
    return { name: npm[1], ref: npm[2] }
}

function isNamePattern(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64
    && /^[a-z0-9]+(?:-[a-z0-9]+)*(?:-?\*)?$/.test(value)
}

function isCatalogResource(value: unknown): value is CatalogResource {
  if (!isRecord(value) || Object.keys(value).some(key => !fields.has(key)))
    return false
  const { id, kind, source, language, dependency, required, names } = value
  if (!isNamePattern(id) || id.endsWith('*') || (kind !== 'skill' && kind !== 'extension')
    || typeof source !== 'string' || !sourceIdentity(source))
    return false
  if (language !== undefined && !isStringMember(languages, language))
    return false
  if (dependency !== undefined && (!language || typeof dependency !== 'string'
    || dependency.length > 256 || !validPath(dependency.replace(/^@/, ''))))
    return false
  if (required !== undefined && typeof required !== 'boolean')
    return false
  if (names === undefined)
    return kind === 'extension'
  return Array.isArray(names) && names.length > 0 && names.length <= 128
    && names.every(isNamePattern) && new Set(names).size === names.length
}

function resourceKey(resource: CatalogResource) {
  return JSON.stringify([resource.kind, sourceIdentity(resource.source), resource.language, resource.dependency, resource.names?.slice().sort()])
}

export function parseCatalog(text: string): Catalog {
  if (Buffer.byteLength(text) > MAX_CATALOG_BYTES)
    throw new Error('资源清单超过大小限制')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  }
  catch {
    throw new Error('资源清单不是有效的 JSON')
  }
  if (!isRecord(parsed) || parsed.version !== 1 || Object.keys(parsed).length !== 2
    || !Array.isArray(parsed.resources) || parsed.resources.length > 256)
    throw new Error('资源清单版本或格式无效')
  const ids = new Set<string>()
  const keys = new Set<string>()
  const resources: CatalogResource[] = []
  for (const item of parsed.resources) {
    if (!isCatalogResource(item))
      throw new Error(`资源清单第 ${resources.length + 1} 项无效`)
    const key = resourceKey(item)
    if (ids.has(item.id) || keys.has(key))
      throw new Error(`资源清单有重复项 ${item.id}`)
    ids.add(item.id)
    keys.add(key)
    resources.push(item)
  }
  return { version: 1, resources }
}

export function matchCatalog(catalog: Catalog, targets: readonly CatalogTarget[]) {
  return catalog.resources.filter(resource => !resource.language || targets.some(target =>
    target.language === resource.language && (!resource.dependency || target.dependencies.includes(resource.dependency))))
}

export function diffCatalog(previous: readonly CatalogResource[], current: readonly CatalogResource[]) {
  const remaining = new Map(previous.map(item => [item.id, item]))
  const added: CatalogResource[] = []
  const changed: { before: CatalogResource, after: CatalogResource }[] = []
  for (const after of current) {
    const before = remaining.get(after.id)
    if (!before)
      added.push(after)
    else if (resourceKey(before) !== resourceKey(after) || Boolean(before.required) !== Boolean(after.required))
      changed.push({ before, after })
    remaining.delete(after.id)
  }
  return { added, changed, removed: [...remaining.values()] }
}

function exactRevision(name: string, ref: string) {
  if (!name.startsWith('npm:'))
    return /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(ref)
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.exec(ref)
  if (!version)
    return false
  return !version[4]?.split('.').some(part => /^0\d+$/.test(part))
}

// A visible name is a reuse candidate, not proof of source, version, or complete coverage.
export function resourceStatus(resource: CatalogResource, skillNames: readonly string[], personal: readonly string[], project: readonly string[] = []) {
  const desired = sourceIdentity(resource.source)
  if (!desired)
    return 'conflict'
  let configured = false
  let pinned: string | undefined
  for (const [scope, sources] of Object.entries({ personal, project })) {
    for (const source of sources) {
      const installed = sourceIdentity(source.replace(/^(?:git:)?(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])/i, 'git:github.com/'))
      // Pi may already have an npm version range that the catalog does not accept.
      if (!installed && source.startsWith(desired.name + '@'))
        return 'conflict'
      if (installed?.name !== desired.name)
        continue
      if (installed.ref === desired.ref) {
        configured = true
        continue
      }
      if (scope !== 'project' || resource.kind !== 'skill' || desired.ref || !installed.ref
        || !exactRevision(installed.name, installed.ref) || (pinned && pinned !== installed.ref))
        return 'conflict'
      pinned = installed.ref
    }
  }
  if (pinned)
    return configured ? 'conflict' : 'pinned'
  const visible = resource.names?.some(pattern => pattern.endsWith('*')
    ? skillNames.some(name => name.startsWith(pattern.slice(0, -1)))
    : skillNames.includes(pattern))
  if (visible && resource.kind === 'skill')
    return 'reuse'
  if (configured)
    return 'configured'
  // A companion Skill may be registered separately. Do not infer extension availability.
  return visible ? 'conflict' : 'missing'
}
