import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { toRelative } from './safe-path.js'

export const DEFAULT_MAX_RESULTS = 100
export const MAX_MAX_RESULTS = 1000
const CONTEXT_LINES = 2
const MAX_LINE_LENGTH = 400
const MAX_FILE_BYTES = 32 * 1024 * 1024
const DEFAULT_TIME_LIMIT_MS = 25_000

/** Разширения, които се приемат за бинарни и не се претърсват. */
export const BINARY_EXTENSIONS = new Set([
  '.bin', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.zip', '.cf', '.cfe', '.epf', '.erf',
  '.dll', '.exe', '.pdf', '.wmf', '.emf', '.tif', '.tiff', '.geo', '.grs', '.mxl', '.so',
])

export function isBinaryPath(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase())
}

/**
 * Glob → RegExp върху пътя с прави черти. Поддържа `**`, `*`, `?` и `{a,b}`.
 * Шаблон без `/` се сравнява само с името на файла (напр. `*.bsl`).
 */
export function globToRegExp(glob: string): { regex: RegExp; basenameOnly: boolean } {
  const pattern = glob.trim().split('\\').join('/').replace(/^\.\//, '')
  const basenameOnly = !pattern.includes('/')
  let out = ''
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++
        if (pattern[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (c === '?') {
      out += '[^/]'
    } else if (c === '{') {
      depth++
      out += '(?:'
    } else if (c === '}' && depth > 0) {
      depth--
      out += ')'
    } else if (c === ',' && depth > 0) {
      out += '|'
    } else {
      out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
    }
  }
  if (depth > 0) throw new Error(`Невалиден glob (незатворена "{"): ${glob}`)
  return { regex: new RegExp(`^${out}$`, 'iu'), basenameOnly }
}

export interface SearchOptions {
  pattern: string
  regex?: boolean
  glob?: string
  maxResults?: number
  timeLimitMs?: number
}

export interface SearchMatch {
  file: string
  line: number
  text: string
  before: string[]
  after: string[]
}

export interface SearchResult {
  matches: SearchMatch[]
  filesSearched: number
  /** true: достигнат е maxResults и има още съвпадения. */
  truncated: boolean
  /** true: търсенето е спряно по време; стеснете го с glob. */
  timedOut: boolean
}

function clip(line: string): string {
  return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line
}

/**
 * Търсене в експорта. Кодът на 1С не различава главни и малки букви, затова и търсенето не ги различава.
 * `root` трябва да е вече проверената (realpath) папка на експорта; symlink-ове не се следват.
 */
export async function searchDump(root: string, options: SearchOptions): Promise<SearchResult> {
  if (typeof options.pattern !== 'string' || !options.pattern) throw new Error('Параметърът "pattern" е задължителен')
  let matcher: RegExp
  if (options.regex) {
    try {
      matcher = new RegExp(options.pattern, 'iu')
    } catch (err) {
      throw new Error(`Невалиден регулярен израз: ${err instanceof Error ? err.message : String(err)}`)
    }
  } else {
    matcher = new RegExp(options.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  }
  const glob = options.glob ? globToRegExp(options.glob) : null
  const maxResults = Math.min(Math.max(1, Math.floor(options.maxResults ?? DEFAULT_MAX_RESULTS)), MAX_MAX_RESULTS)
  const deadline = Date.now() + (options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS)

  const result: SearchResult = { matches: [], filesSearched: 0, truncated: false, timedOut: false }

  async function searchFile(path: string): Promise<void> {
    const info = await stat(path)
    if (info.size > MAX_FILE_BYTES) return
    const bytes = await readFile(path)
    // Бинарен файл с текстово разширение: има нулев байт в началото.
    if (bytes.subarray(0, 4096).includes(0)) return
    result.filesSearched++
    const lines = bytes.toString('utf-8').replace(/^\uFEFF/, '').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!matcher.test(lines[i])) continue
      if (result.matches.length >= maxResults) {
        result.truncated = true
        return
      }
      result.matches.push({
        file: toRelative(root, path),
        line: i + 1,
        text: clip(lines[i]),
        before: lines.slice(Math.max(0, i - CONTEXT_LINES), i).map(clip),
        after: lines.slice(i + 1, i + 1 + CONTEXT_LINES).map(clip),
      })
    }
  }

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (result.truncated || result.timedOut) return
      if (Date.now() > deadline) {
        result.timedOut = true
        return
      }
      if (e.isSymbolicLink()) continue
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        await walk(path)
      } else if (e.isFile()) {
        if (isBinaryPath(e.name)) continue
        if (glob) {
          const subject = glob.basenameOnly ? e.name : toRelative(root, path)
          if (!glob.regex.test(subject)) continue
        }
        await searchFile(path)
      }
    }
  }

  await walk(root)
  return result
}
