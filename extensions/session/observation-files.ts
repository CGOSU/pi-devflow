import { hash } from 'node:crypto'
import { lstat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { ARCHIVE_LIMIT } from '../../src/observation-text.ts'
import { diagnosticDirectory, diagnosticErrorCode, readDiagnosticText } from '../diagnostics/diagnostic-storage.ts'

async function observationFile(ctx: ExtensionContext, id: string, bytes: number, create: boolean) {
  if (typeof id !== 'string' || !/^df_[0-9a-f]{24}$/.test(id))
    throw new Error('归档编号无效。')
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > ARCHIVE_LIMIT)
    throw new RangeError('归档字节数无效。')
  const root = ctx.sessionManager.getSessionDir()
  const session = ctx.sessionManager.getSessionId()
  if (!root || !session)
    throw new Error('当前会话没有持久化目录或标识。')
  const folder = await diagnosticDirectory(root, ['devflow-observations', hash('sha256', session)], create)
  if (process.platform !== 'win32') {
    for (const path of [dirname(folder), folder]) {
      if (((await lstat(path)).mode & 0o777) !== 0o700)
        throw new Error('归档目录权限不安全。')
    }
  }
  return join(folder, id + '.txt')
}

async function readText(file: string, bytes: number) {
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1 || info.size !== bytes
    || (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600))
    throw new Error('归档文件类型、权限或大小不符。')
  const text = await readDiagnosticText(file, bytes)
  if (Buffer.byteLength(text) !== bytes)
    throw new Error('归档文本字节数不符。')
  return text
}

export async function writeObservation(ctx: ExtensionContext, id: string, text: string): Promise<void> {
  const bytes = Buffer.byteLength(text)
  const file = await observationFile(ctx, id, bytes, true)
  try {
    await writeFile(file, text, { flag: 'wx', mode: 0o600 })
  }
  catch (error) {
    if (diagnosticErrorCode(error) !== 'EEXIST' || await readText(file, bytes) !== text)
      throw error
  }
}

export async function readObservation(ctx: ExtensionContext, id: string, bytes: number): Promise<string> {
  return readText(await observationFile(ctx, id, bytes, false), bytes)
}
