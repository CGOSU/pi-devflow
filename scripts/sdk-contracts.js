import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const [release, version] = process.argv.slice(2)
if (!release || !version || version === '1.6.1')
  throw new Error('Usage: node scripts/sdk-contracts.js <other-release-root> <other-version>')

function verify(directory, modules, expected) {
  const cwd = join(directory, 'extensions')
  for (const name of ['pi-ai', 'pi-agent-core', 'pi-coding-agent', 'pi-tui']) {
    const id = `@earendil-works/${name}`
    const source = realpathSync(join(modules, id))
    const url = execFileSync(process.execPath, ['--input-type=module', '-e', `console.log(import.meta.resolve('${id}'))`], { cwd, encoding: 'utf8' })
    const entry = realpathSync(fileURLToPath(url.trim()))
    assert.ok(entry.startsWith(source + sep), entry)
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    assert.equal(manifest.version, expected, source)
    console.log(id, manifest.version, entry)
  }
}

function run(source, expected) {
  const directory = mkdtempSync(join(tmpdir(), 'devflow-sdk-'))
  try {
    for (const path of ['package.json', 'extensions', 'src', 'skills', 'test', 'scripts'])
      cpSync(join(root, path), join(directory, path), { recursive: true })
    const modules = join(source, 'node_modules')
    mkdirSync(join(directory, 'node_modules'))
    for (const dep of ['@earendil-works', 'typebox', 'smol-toml']) {
      const from = dep === '@earendil-works' ? modules : join(root, 'node_modules')
      symlinkSync(realpathSync(join(from, dep)), join(directory, 'node_modules', dep), 'junction')
    }
    verify(directory, modules, expected)
    const files = ['auto-model-runtime', 'context-system-preservation', 'compaction-sdk', 'provider-request-recovery', 'workflow-user-control', 'session-handoff']
    const options = []
    if (expected === '1.6.1') {
      files.push('isolated-thinking-cache', 'workflow-runtime-exports')
    }
    else {
      // This fake host borrows private AgentSession methods, not the public SDK contract.
      console.log('Baseline only: AgentSession.prompt partial host, pi-ai dist projection, Jiti loader probe')
      options.push('--test-skip-pattern=^Auto pre-applies fixed model before AgentSession\\.prompt validates missing or unauthenticated host model$')
    }
    execFileSync(process.execPath, ['scripts/test.js', ...options, ...files.map(name => `test/${name}.test.js`)], { cwd: directory, stdio: 'inherit' })
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

run(root, '1.6.1')
run(resolve(release), version)
