import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Guard explicit source edits, including examples in docs directories. Version
// metadata and documentation can reside anywhere in a project.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|sass|less|html?|wxml|wxss|wxs|go|rs|pyi?|rb|php|java|kts?|swift|cs|c|h|cc|cpp|cxx|hpp|mm?|dart|lua|sql|sh|bash|zsh|fish|ps1|bat|cmd|gradle|cmake)$/
const BUILD_FILES = new Set(['makefile', 'dockerfile', 'cmakelists.txt', 'rakefile'])

function isSource(path: string) {
  const name = basename(path).toLowerCase()
  return SOURCE_FILE.test(name) || BUILD_FILES.has(name)
}

function targetsSource(path: string, cwd: string) {
  // Pi accepts @paths, ~/paths and file URLs for edit/write.
  let target = path.replace(/^@/, '').replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
  if (process.platform === 'win32' && !target.includes('\\'))
    target = target.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])\//i, '$1:/')
  if (target.startsWith('file://'))
    target = fileURLToPath(target)
  else if (target.startsWith('~/') || (process.platform === 'win32' && target.startsWith('~\\')))
    target = join(homedir(), target.slice(2))
  const absolute = resolve(cwd, target)
  if (isSource(absolute))
    return true
  return lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() === true && isSource(realpathSync(absolute))
}

export function createDocsBoundary(pi: ExtensionAPI, getActiveRole: (ctx: ExtensionContext) => string | undefined) {
  pi.on('tool_call', (event, ctx) => {
    if ((event.toolName !== 'edit' && event.toolName !== 'write') || getActiveRole(ctx) !== 'docs-commit')
      return
    try {
      if (typeof event.input.path === 'string' && !targetsSource(event.input.path, ctx.cwd))
        return
    }
    catch {
      return { block: true, reason: '[pi-init-docs-boundary] 无法核实写入目标，请先核对文件路径和链接。' }
    }
    return { block: true, reason: '[pi-init-docs-boundary] 文档收尾角色可维护文档和版本信息。源码修改请交给 developer-test。' }
  })
}
