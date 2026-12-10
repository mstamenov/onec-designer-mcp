import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { FORM_BIN, MODULE_DIR, MODULE_FILE } from './form-modules.js'
import { resolveInside, toRelative } from './safe-path.js'
import { isBinaryPath } from './search.js'

export const DEFAULT_READ_LIMIT = 500
export const MAX_READ_LIMIT = 2000
const MAX_DIR_ENTRIES = 500

export interface ReadOptions {
  path: string
  /** Първият ред за четене, от 1. */
  offset?: number
  /** Брой редове. */
  limit?: number
}

/**
 * Чете файл (или изброява папка) от експорта. `root` е dumpDir на клиента; пътят се проверява
 * от resolveInside. Големите файлове се четат на части по редове; за бинарните се връща само размерът.
 */
export async function readDumpObject(root: string, options: ReadOptions): Promise<Record<string, unknown>> {
  const absolute = resolveInside(root, options.path ?? '')
  const realRoot = resolveInside(root, '')
  const rel = toRelative(realRoot, absolute) || '.'
  const info = await stat(absolute)

  if (info.isDirectory()) {
    const entries = await readdir(absolute, { withFileTypes: true })
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    return {
      path: rel,
      type: 'directory',
      totalEntries: entries.length,
      truncated: entries.length > MAX_DIR_ENTRIES,
      entries: entries.slice(0, MAX_DIR_ENTRIES).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
    }
  }

  if (isBinaryPath(absolute)) {
    const out: Record<string, unknown> = { path: rel, type: 'binary', binary: true, sizeBytes: info.size }
    if (basename(absolute).toLowerCase() === FORM_BIN.toLowerCase()) {
      const module = join(dirname(absolute), MODULE_DIR, MODULE_FILE)
      if (existsSync(module)) {
        out.modulePath = toRelative(realRoot, module)
        out.note = 'Обикновена форма. Кодът на модула ѝ е извлечен в modulePath.'
      } else {
        out.note = 'Обикновена форма без код в модула.'
      }
    }
    return out
  }

  const bytes = await readFile(absolute)
  if (bytes.subarray(0, 4096).includes(0)) {
    return { path: rel, type: 'binary', binary: true, sizeBytes: info.size }
  }

  const lines = bytes.toString('utf-8').replace(/^﻿/, '').split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const offset = Math.max(1, Math.floor(options.offset ?? 1))
  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? DEFAULT_READ_LIMIT)), MAX_READ_LIMIT)
  const slice = lines.slice(offset - 1, offset - 1 + limit)
  const end = offset - 1 + slice.length
  const out: Record<string, unknown> = {
    path: rel,
    type: 'text',
    sizeBytes: info.size,
    totalLines: lines.length,
    offset,
    returnedLines: slice.length,
    hasMore: end < lines.length,
  }
  if (end < lines.length) out.nextOffset = end + 1
  out.content = slice.join('\n')
  return out
}
