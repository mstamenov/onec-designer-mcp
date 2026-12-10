import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AuthConfig, ClientConfig, DesignerConfig, InfobaseConfig, RepositoryConfig } from './types.js'

export class ConfigError extends Error {}

/** config.json лежи до сървъра (до package.json), освен ако не е зададен ONEC_DESIGNER_CONFIG. */
export function getConfigPath(): string {
  if (process.env.ONEC_DESIGNER_CONFIG) return process.env.ONEC_DESIGNER_CONFIG
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json')
}

export function loadConfig(): DesignerConfig {
  const path = getConfigPath()
  if (!existsSync(path)) {
    throw new ConfigError(
      `Не е намерен конфигурационният файл: ${path}. Копирайте config.example.json като config.json или задайте ONEC_DESIGNER_CONFIG.`,
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8').replace(/^﻿/, ''))
  } catch (err) {
    // Съобщението на JSON.parse може да цитира част от файла (и парола), затова от него взимаме само мястото.
    const where = /line (\d+) column (\d+)/.exec(err instanceof Error ? err.message : '')
    throw new ConfigError(
      `Конфигурационният файл не е валиден JSON: ${path}` +
        (where ? ` (ред ${where[1]}, колона ${where[2]})` : '') +
        '. Честа причина: в пътищата обратната черта се пише двойна ("C:\\\\Bases\\\\Example").',
    )
  }
  return normalizeConfig(raw)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function requireString(obj: Record<string, unknown>, key: string, where: string): string {
  const v = obj[key]
  if (typeof v !== 'string' || !v.trim()) throw new ConfigError(`${where}: липсва или е празно полето "${key}"`)
  return v
}

function requireAbsolute(path: string, key: string, where: string): string {
  if (!isAbsolute(path)) throw new ConfigError(`${where}: "${key}" трябва да е абсолютен път`)
  return path
}

const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
const PLATFORM_VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/

/**
 * Файлът е недоверен по типове JSON: взимаме само познатите полета и само с очакваните типове.
 * Съобщенията за грешка никога не съдържат стойности на пароли.
 */
export function normalizeConfig(raw: unknown): DesignerConfig {
  if (!isRecord(raw)) throw new ConfigError('Конфигурацията трябва да е JSON обект')

  const platformDirs: string[] = []
  if (raw.platformDirs !== undefined) {
    if (!Array.isArray(raw.platformDirs) || raw.platformDirs.some((d) => typeof d !== 'string' || !d)) {
      throw new ConfigError('"platformDirs" трябва да е масив от пътища')
    }
    for (const d of raw.platformDirs as string[]) platformDirs.push(requireAbsolute(d, 'platformDirs', 'config'))
  }
  let platformPath: string | undefined
  if (raw.platformPath !== undefined) {
    platformPath = requireAbsolute(requireString(raw, 'platformPath', 'config'), 'platformPath', 'config')
  }
  if (!platformDirs.length && !platformPath) {
    throw new ConfigError('Задайте "platformDirs" (папки с версии на платформата) или "platformPath" (път до 1cv8.exe)')
  }

  const workDir = requireAbsolute(requireString(raw, 'workDir', 'config'), 'workDir', 'config')

  let defaultTimeoutMinutes = 30
  if (raw.defaultTimeoutMinutes !== undefined) {
    const t = raw.defaultTimeoutMinutes
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) {
      throw new ConfigError('"defaultTimeoutMinutes" трябва да е положително число')
    }
    defaultTimeoutMinutes = t
  }

  if (!Array.isArray(raw.clients)) throw new ConfigError('"clients" трябва да е масив')
  const clients: ClientConfig[] = []
  const seen = new Set<string>()
  raw.clients.forEach((c, i) => {
    const client = normalizeClient(c, i, !!platformPath, platformDirs.length > 0)
    if (seen.has(client.id)) throw new ConfigError(`Повтарящо се id на клиент: "${client.id}"`)
    seen.add(client.id)
    clients.push(client)
  })

  return { platformDirs, platformPath, workDir, defaultTimeoutMinutes, clients }
}

function normalizeClient(raw: unknown, index: number, hasPlatformPath: boolean, hasPlatformDirs: boolean): ClientConfig {
  if (!isRecord(raw)) throw new ConfigError(`clients[${index}] трябва да е обект`)
  const id = requireString(raw, 'id', `clients[${index}]`)
  if (!CLIENT_ID_RE.test(id)) {
    throw new ConfigError(`clients[${index}]: "id" може да съдържа само малки латински букви, цифри, "-" и "_"`)
  }
  const where = `клиент "${id}"`
  const name = requireString(raw, 'name', where)

  let aliases: string[] = []
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases) || raw.aliases.some((a) => typeof a !== 'string')) {
      throw new ConfigError(`${where}: "aliases" трябва да е масив от низове`)
    }
    aliases = (raw.aliases as string[]).filter((a) => a.trim())
  }

  let platformVersion: string | undefined
  if (raw.platformVersion !== undefined) {
    platformVersion = requireString(raw, 'platformVersion', where)
    if (!PLATFORM_VERSION_RE.test(platformVersion)) {
      throw new ConfigError(`${where}: "platformVersion" трябва да е във вида 8.3.25.1286`)
    }
    if (!hasPlatformDirs) throw new ConfigError(`${where}: има "platformVersion", но липсва "platformDirs"`)
  } else if (!hasPlatformPath) {
    throw new ConfigError(`${where}: задайте "platformVersion" или общ "platformPath"`)
  }

  const client: ClientConfig = {
    id,
    name,
    aliases,
    infobase: normalizeInfobase(raw.infobase, where),
    dumpDir: requireAbsolute(requireString(raw, 'dumpDir', where), 'dumpDir', where),
  }
  if (platformVersion) client.platformVersion = platformVersion
  const auth = normalizeAuth(raw.auth, where)
  if (auth) client.auth = auth
  const repository = normalizeRepository(raw.repository, where)
  if (repository) client.repository = repository
  if (raw.allowLoad !== undefined) {
    if (typeof raw.allowLoad !== 'boolean') throw new ConfigError(`${where}: "allowLoad" трябва да е true или false`)
    if (raw.allowLoad) client.allowLoad = true
  }
  if (raw.webUrl !== undefined && raw.webUrl !== null && raw.webUrl !== '') {
    if (typeof raw.webUrl !== 'string' || !/^https?:\/\/\S+$/i.test(raw.webUrl.trim())) {
      throw new ConfigError(`${where}: "webUrl" трябва да е адрес, започващ с http:// или https://`)
    }
    client.webUrl = raw.webUrl.trim()
  }
  if (raw.allowUpdateDb !== undefined) {
    if (typeof raw.allowUpdateDb !== 'boolean') throw new ConfigError(`${where}: "allowUpdateDb" трябва да е true или false`)
    if (raw.allowUpdateDb) client.allowUpdateDb = true
  }
  return client
}

function normalizeInfobase(raw: unknown, where: string): InfobaseConfig {
  if (!isRecord(raw)) throw new ConfigError(`${where}: липсва "infobase"`)
  if (typeof raw.file === 'string' && raw.file) {
    return { file: requireAbsolute(raw.file, 'infobase.file', where) }
  }
  if (typeof raw.server === 'string' && raw.server && typeof raw.ref === 'string' && raw.ref) {
    return { server: raw.server, ref: raw.ref }
  }
  throw new ConfigError(`${where}: "infobase" трябва да е { "file": "..." } или { "server": "...", "ref": "..." }`)
}

function normalizeAuth(raw: unknown, where: string): AuthConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) throw new ConfigError(`${where}: "auth" трябва да е обект`)
  if (raw.os === true) return { os: true }
  if (typeof raw.user === 'string' && raw.user) {
    if (raw.password !== undefined && typeof raw.password !== 'string') {
      throw new ConfigError(`${where}: "auth.password" трябва да е низ`)
    }
    return { user: raw.user, password: typeof raw.password === 'string' ? raw.password : '' }
  }
  throw new ConfigError(`${where}: "auth" трябва да е { "os": true } или { "user": "...", "password": "..." }`)
}

function normalizeRepository(raw: unknown, where: string): RepositoryConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) throw new ConfigError(`${where}: "repository" трябва да е обект`)
  const path = requireString(raw, 'path', `${where}, repository`)
  const user = requireString(raw, 'user', `${where}, repository`)
  if (raw.password !== undefined && typeof raw.password !== 'string') {
    throw new ConfigError(`${where}: "repository.password" трябва да е низ`)
  }
  return { path, user, password: typeof raw.password === 'string' ? raw.password : '' }
}

/** Версиите на платформата, инсталирани в platformDirs (папки с bin\1cv8.exe). */
export function installedPlatformVersions(config: DesignerConfig): string[] {
  const versions = new Set<string>()
  for (const dir of config.platformDirs) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (PLATFORM_VERSION_RE.test(name) && existsSync(join(dir, name, 'bin', '1cv8.exe'))) versions.add(name)
    }
  }
  return [...versions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

export class PlatformNotFoundError extends Error {}

/** Пътят до 1cv8.exe за клиента. Хвърля PlatformNotFoundError с наличните версии, ако го няма. */
export function resolvePlatformExe(config: DesignerConfig, client: ClientConfig): string {
  if (client.platformVersion) {
    for (const dir of config.platformDirs) {
      const exe = join(dir, client.platformVersion, 'bin', '1cv8.exe')
      if (existsSync(exe)) return exe
    }
    const installed = installedPlatformVersions(config)
    throw new PlatformNotFoundError(
      `Не е намерен 1cv8.exe за версия ${client.platformVersion} (клиент "${client.id}"). ` +
        (installed.length ? `Инсталирани версии: ${installed.join(', ')}.` : 'В platformDirs няма инсталирани версии.'),
    )
  }
  if (config.platformPath && existsSync(config.platformPath)) return config.platformPath
  throw new PlatformNotFoundError(`Не е намерен 1cv8.exe: ${config.platformPath ?? '(platformPath не е зададен)'}`)
}

function normalizeName(s: string): string {
  return s.toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

export interface ClientMatch {
  client: ClientConfig
  matchedBy: 'id' | 'name' | 'alias' | 'infobase'
  exact: boolean
}

/** Търси клиент по id, име или alias, без значение от главни/малки букви. Точните съвпадения са първи. */
export function findClients(config: DesignerConfig, query: string): ClientMatch[] {
  const q = normalizeName(query)
  if (!q) return []
  const exact: ClientMatch[] = []
  const partial: ClientMatch[] = []
  for (const client of config.clients) {
    const candidates: [string, ClientMatch['matchedBy']][] = [
      [client.id, 'id'],
      [client.name, 'name'],
      ...client.aliases.map((a): [string, ClientMatch['matchedBy']] => [a, 'alias']),
    ]
    const hitExact = candidates.find(([value]) => normalizeName(value) === q)
    if (hitExact) {
      exact.push({ client, matchedBy: hitExact[1], exact: true })
      continue
    }
    const hitPartial = candidates.find(([value]) => {
      const n = normalizeName(value)
      return n.includes(q) || q.includes(n)
    })
    if (hitPartial) partial.push({ client, matchedBy: hitPartial[1], exact: false })
  }
  return exact.length ? exact : partial
}

/** Името на базата: Ref при сървърна база, последната папка от пътя при файлова. */
export function infobaseName(client: ClientConfig): string {
  if ('file' in client.infobase) return client.infobase.file.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  return client.infobase.ref
}

/**
 * Като findClients, но търси и по името на базата. Само за справки (напр. адреса на уеб приложението):
 * параметърът `client` на операциите върху базата не приема име на база.
 */
export function findClientsOrBases(config: DesignerConfig, query: string): ClientMatch[] {
  const q = normalizeName(query)
  if (!q) return []
  const byClient = findClients(config, query)
  const found = new Map<string, ClientMatch>()
  for (const m of byClient) found.set(m.client.id, m)
  for (const client of config.clients) {
    const n = normalizeName(infobaseName(client))
    if (!n) continue
    const exact = n === q
    if (!exact && !(n.includes(q) || q.includes(n))) continue
    const existing = found.get(client.id)
    if (!existing || (exact && !existing.exact)) found.set(client.id, { client, matchedBy: 'infobase', exact })
  }
  const all = [...found.values()]
  const exactOnes = all.filter((m) => m.exact)
  return exactOnes.length ? exactOnes : all
}

/** Клиентът за параметъра `client` на инструментите: id, име или alias, но само при еднозначно съвпадение. */
export function requireClient(config: DesignerConfig, query: unknown): ClientConfig {
  if (typeof query !== 'string' || !query.trim()) throw new ConfigError('Параметърът "client" е задължителен')
  const matches = findClients(config, query)
  if (matches.length === 1) return matches[0].client
  if (!matches.length) {
    throw new ConfigError(`Няма клиент "${query}". Налични: ${config.clients.map((c) => c.id).join(', ') || '(няма)'}`)
  }
  throw new ConfigError(`"${query}" съвпада с няколко клиента: ${matches.map((m) => m.client.id).join(', ')}. Подайте id.`)
}
