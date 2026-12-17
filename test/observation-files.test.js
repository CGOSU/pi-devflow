import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { readObservation, writeObservation } from '../extensions/session/observation-files.ts'
import { withTempDirectory } from './support/temp-directory.js'

const id = 'df_0123456789abcdef01234567'
const limit = 4 * 1024 * 1024
function context(dir, session = 'one') {
  return { sessionManager: { getSessionDir: () => dir, getSessionId: () => session } }
}

test('归档按会话隔离，复用相同内容且不覆盖冲突文件', () => withTempDirectory(async (dir) => {
  const first = context(dir, '../one'), second = context(dir, 'two')
  const text = '中文🚀\r\n'
  const bytes = Buffer.byteLength(text)
  await writeObservation(first, id, text)
  const root = join(dir, 'devflow-observations')
  const folder = join(root, hash('sha256', '../one'))
  const file = join(folder, id + '.txt')
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(root)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(folder)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  }
  await writeObservation(first, id, text)
  await assert.rejects(writeObservation(first, id, 'x'.repeat(bytes)))
  await assert.rejects(readObservation(second, id, bytes))
  await writeObservation(second, id, '')
  assert.equal(await readObservation(second, id, 0), '')
  assert.equal(await readObservation(first, id, bytes), text)
  await assert.rejects(readObservation(first, id, bytes + 1))
  await assert.rejects(readObservation(first, id, bytes - 1))
}))

test('仅持久会话可读写有效归档，按 UTF-8 限制为 4 MiB', () => withTempDirectory(async (dir) => {
  const ctx = context(dir)
  for (const invalid of ['../' + id, id + '\n', id.slice(1), id.toUpperCase(), id.replace('a', 'g'), id + '0']) {
    await assert.rejects(writeObservation(ctx, invalid, 'x'))
    await assert.rejects(readObservation(ctx, invalid, 1))
  }
  await assert.rejects(writeObservation(context(''), id, 'x'))
  await assert.rejects(readObservation(context(''), id, 1))
  const text = '🚀'.repeat(limit / 4)
  await assert.rejects(writeObservation(ctx, id, text + 'x'))
  assert.deepEqual(await fs.readdir(dir), [])
  await writeObservation(ctx, id, text)
  assert.equal(await readObservation(ctx, id, limit), text)
  for (const invalid of [-1, 0.5, Number.NaN, limit + 1])
    await assert.rejects(readObservation(ctx, id, invalid))
}))

test('拒绝目录和文件链接、硬链接及非普通文件', { skip: process.platform === 'win32' }, () => withTempDirectory(async (dir) => {
  const ctx = context(dir)
  const root = join(dir, 'devflow-observations')
  const folder = join(root, hash('sha256', 'one'))
  const file = join(folder, id + '.txt')
  const outside = join(dir, 'outside')
  await fs.mkdir(outside, { mode: 0o700 })
  const reject = async () => {
    await assert.rejects(writeObservation(ctx, id, 'x'))
    await assert.rejects(readObservation(ctx, id, 1))
  }
  for (const path of [root, folder]) {
    await fs.symlink(outside, path)
    await reject()
    await fs.unlink(path)
    await fs.mkdir(path, { mode: 0o700 })
  }
  assert.deepEqual(await fs.readdir(outside), [])
  const target = join(outside, 'original')
  await fs.writeFile(target, 'x', { mode: 0o600 })
  for (const link of [fs.symlink, fs.link]) {
    await link(target, file)
    await reject()
    await fs.unlink(file)
  }
  await writeObservation(ctx, id, 'x')
  await fs.chmod(folder, 0o755)
  await reject()
  await fs.chmod(folder, 0o700)
  await fs.chmod(file, 0o644)
  await reject()
  await fs.unlink(file)
  await fs.mkdir(file)
  await reject()
  assert.equal(await fs.readFile(target, 'utf8'), 'x')
}))
