import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findClients, findClientsOrBases, infobaseName, loadConfig, requireClient } from './config.js'
import { clientSecrets, redact } from './designer/args.js'
import { buildLoadList, type LoadList } from './dump/load-list.js'
import { getDumpLock } from './dump/lock.js'
import { parseConfigurationObjects, resolveType } from './dump/objects.js'
import { readDumpObject } from './dump/read.js'
import { resolveInside } from './dump/safe-path.js'
import { DEFAULT_MAX_RESULTS, searchDump } from './dump/search.js'
import { ClientBusyError, JobManager, type JobManagerOptions } from './jobs.js'
import { assertLoadAllowed, dumpJob, loadJob, readDumpMeta, repoUpdateJob, updateAndDumpJob, updateDbJob } from './operations.js'
import type { ClientConfig, DesignerConfig, DumpMode, JobRecord } from './types.js'

type Args = Record<string, unknown>

const json = (value: unknown) => JSON.stringify(value, null, 2)

/** true, ако отговорът на инструмента е JSON обект с поле error на най-горно ниво. */
export function isErrorPayload(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'error' in parsed
  } catch {
    return false
  }
}

let managerOptions: JobManagerOptions = {}
let manager: JobManager | null = null

/** За тестове: подменя стартирането на процеси и нулира мениджъра на задачите. */
export function setJobManagerOptions(options: JobManagerOptions): void {
  managerOptions = options
  manager = null
}

function getManager(config: DesignerConfig): JobManager {
  if (!manager || manager.workDir !== config.workDir) manager = new JobManager(config.workDir, managerOptions)
  return manager
}

/** Описание на клиента за връщане навън. Нарочно изброява полетата едно по едно: паролите не са сред тях. */
function describeClient(client: ClientConfig): Record<string, unknown> {
  const meta = readDumpMeta(client)
  return {
    id: client.id,
    name: client.name,
    aliases: client.aliases,
    platformVersion: client.platformVersion ?? null,
    infobase:
      'file' in client.infobase
        ? { type: 'file', path: client.infobase.file }
        : { type: 'server', server: client.infobase.server, ref: client.infobase.ref },
    auth: !client.auth ? 'none' : 'os' in client.auth ? 'os' : 'user',
    hasRepository: !!client.repository,
    dumpDir: client.dumpDir,
    lastDump: meta
      ? {
          exportedAt: meta.exportedAt,
          mode: meta.mode,
          updatedFromRepository: meta.updatedFromRepository ?? false,
          repositoryUpdatedAt: meta.repositoryUpdatedAt ?? null,
          repositoryVersion: meta.repositoryVersion,
        }
      : null,
    webUrl: client.webUrl ?? null,
    allowLoad: client.allowLoad === true,
    allowUpdateDb: client.allowUpdateDb === true,
  }
}

function describeJob(config: DesignerConfig, job: JobRecord, withLog: boolean): Record<string, unknown> {
  const secrets = config.clients.filter((c) => c.id === job.clientId).flatMap(clientSecrets)
  const start = job.startedAt ? Date.parse(job.startedAt) : null
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now()
  const out: Record<string, unknown> = {
    jobId: job.id,
    client: job.clientId,
    kind: job.kind,
    status: job.status,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    durationSeconds: start === null ? null : Math.max(0, Math.round((end - start) / 1000)),
    exitCode: job.exitCode ?? null,
    steps: job.steps,
  }
  if (job.error) out.errorReason = job.error
  if (job.warnings.length) out.warnings = job.warnings
  if (job.notes.length) out.notes = job.notes
  if (job.result) out.result = job.result
  if (withLog) {
    out.logPath = job.logPath
    out.logTail = getManager(config)
      .logTail(job)
      .map((line) => redact(line, secrets))
  }
  return out
}

function started(job: JobRecord, extra: Record<string, unknown> = {}): string {
  return json({
    jobId: job.id,
    client: job.clientId,
    kind: job.kind,
    status: job.status,
    ...extra,
    next: 'Задачата върви във фонов режим. Проверявайте я с job_status.',
  })
}

function parseMode(value: unknown, fallback: DumpMode | null): DumpMode {
  if (value === undefined || value === null) {
    if (fallback) return fallback
    throw new Error('Параметърът "mode" е задължителен: "incremental" или "full"')
  }
  if (value === 'incremental' || value === 'full') return value
  throw new Error('"mode" трябва да е "incremental" или "full"')
}

export function handleListClients(_args: Args): string {
  const config = loadConfig()
  return json({ count: config.clients.length, clients: config.clients.map(describeClient) })
}

export function handleFindClient(args: Args): string {
  const config = loadConfig()
  if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('Параметърът "name" е задължителен')
  const matches = findClients(config, args.name)
  return json({
    query: args.name,
    found: matches.length,
    matches: matches.map((m) => ({ ...describeClient(m.client), matchedBy: m.matchedBy, exact: m.exact })),
  })
}

export function handleGetWebUrl(args: Args): string {
  const config = loadConfig()
  if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('Параметърът "name" е задължителен')
  const matches = findClientsOrBases(config, args.name)
  const out: Record<string, unknown> = {
    query: args.name,
    found: matches.length,
    matches: matches.map((m) => ({
      id: m.client.id,
      name: m.client.name,
      infobase: infobaseName(m.client),
      webUrl: m.client.webUrl ?? null,
      matchedBy: m.matchedBy,
      exact: m.exact,
    })),
  }
  if (!matches.length) out.note = `Няма клиент или база "${args.name}". Налични: ${config.clients.map((c) => c.id).join(', ') || '(няма)'}`
  else if (matches.every((m) => !m.client.webUrl)) out.note = 'За този клиент няма описан адрес на уеб приложението (webUrl) в config.json.'
  return json(out)
}

export async function handleRepoUpdate(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  let version: string | undefined
  if (args.version !== undefined && args.version !== null && args.version !== '') {
    version = String(args.version)
    if (!/^\d+$/.test(version)) throw new Error('"version" трябва да е номер на версия от хранилището (цяло число)')
  }
  const job = await getManager(config).start(repoUpdateJob(config, client, { version, revised: args.revised === true }))
  return started(job)
}

export async function handleDumpConfig(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  const mode = parseMode(args.mode, null)
  // Ако клиентът има хранилище, преди експорта се взима последната конфигурация от него,
  // за да не се търси в остарял експорт. Изключва се само изрично.
  const repoUpdate = !!client.repository && args.skipRepoUpdate !== true
  const spec = repoUpdate ? updateAndDumpJob(config, client, mode) : dumpJob(config, client, mode)
  const job = await getManager(config).start(spec)
  const extra: Record<string, unknown> = { requestedMode: mode, repoUpdate }
  if (!repoUpdate) {
    extra.note = client.repository
      ? 'Обновяването от хранилището е пропуснато по заявка (skipRepoUpdate); експортът може да не е последната версия.'
      : 'За клиента няма описано хранилище; експортира се конфигурацията, каквато е в базата.'
  }
  return started(job, extra)
}

export async function handleUpdateAndDump(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  const mode = parseMode(args.mode, 'incremental')
  const job = await getManager(config).start(updateAndDumpJob(config, client, mode))
  return started(job, { requestedMode: mode })
}

/** Клиентът за операция, която променя базата: приблизително съвпадение на името не стига. */
function requireExactClient(config: DesignerConfig, value: unknown, tool: string): ClientConfig {
  const client = requireClient(config, value)
  if (!findClients(config, value as string).some((m) => m.exact)) {
    throw new Error(
      `За ${tool} клиентът се подава точно (id, име или alias). "${value}" съвпада само приблизително с "${client.id}".`,
    )
  }
  return client
}

export async function handleUpdateDbConfig(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireExactClient(config, args.client, 'update_db_config')
  const job = await getManager(config).start(updateDbJob(config, client))
  return started(job)
}

export async function handleLoadConfig(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireExactClient(config, args.client, 'load_config')
  assertLoadAllowed(client)

  let list: LoadList | undefined
  if (args.files !== undefined && args.files !== null) {
    if (!Array.isArray(args.files) || !args.files.every((f) => typeof f === 'string' && f.trim())) {
      throw new Error('"files" трябва да е списък от пътища (низове) спрямо dumpDir')
    }
    if (args.files.length === 0) {
      throw new Error('"files" е празен списък. За пълно зареждане пропуснете параметъра.')
    }
    list = buildLoadList(client.dumpDir, args.files as string[])
    if (list.files.length === 0) {
      return json({
        error: 'От подадените "files" не остана нито един файл за зареждане.',
        ...(list.missing.length ? { missing: list.missing } : {}),
        ...(list.ignored.length ? { ignored: list.ignored } : {}),
      })
    }
  }

  const job = await getManager(config).start(loadJob(config, client, list))
  if (!list) return started(job, { dumpDir: client.dumpDir, partial: false })
  const extra: Record<string, unknown> = { dumpDir: client.dumpDir, partial: true, files: list.files }
  if (list.added.length) extra.addedForForms = list.added
  if (list.ignored.length) extra.ignored = list.ignored
  if (list.missing.length) {
    extra.missing = list.missing
    extra.note =
      'Файловете в missing ги няма в dumpDir и са пропуснати. Ако са изтрити обекти: частичното зареждане не ги маха от базата — за това пуснете пълно зареждане (без files).'
  }
  return started(job, extra)
}

function requireJob(config: DesignerConfig, args: Args): JobRecord {
  if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('Параметърът "jobId" е задължителен')
  const job = getManager(config).get(args.jobId)
  if (!job) throw new Error(`Няма задача с id ${args.jobId}`)
  return job
}

export function handleJobStatus(args: Args): string {
  const config = loadConfig()
  return json(describeJob(config, requireJob(config, args), true))
}

export async function handleCancelJob(args: Args): Promise<string> {
  const config = loadConfig()
  const job = requireJob(config, args)
  const outcome = await getManager(config).cancel(job.id)
  return json({ ...outcome, ...describeJob(config, job, false) })
}

/** Проверената папка на експорта на клиента; грешка, ако още няма експорт. */
function dumpRoot(client: ClientConfig): string {
  return resolveInside(client.dumpDir, '')
}

export async function handleListObjects(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  return getDumpLock(client.dumpDir).read(() => {
    const file = join(dumpRoot(client), 'Configuration.xml')
    if (!existsSync(file)) throw new Error('В експорта няма Configuration.xml. Пуснете първо dump_config.')
    const parsed = parseConfigurationObjects(readFileSync(file, 'utf-8'))
    let groups = parsed.groups
    if (typeof args.type === 'string' && args.type.trim()) {
      const tag = resolveType(args.type, groups.map((g) => g.type))
      if (!tag) {
        return json({
          error: `Няма обекти от тип "${args.type}"`,
          availableTypes: groups.map((g) => `${g.type} (${g.count})`),
        })
      }
      groups = groups.filter((g) => g.type === tag)
    }
    return json({
      client: client.id,
      configuration: parsed.name,
      totalObjects: groups.reduce((n, g) => n + g.count, 0),
      types: groups,
    })
  })
}

export async function handleSearchConfig(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('Параметърът "pattern" е задължителен')
  if (args.glob !== undefined && typeof args.glob !== 'string') throw new Error('"glob" трябва да е низ')
  if (typeof args.glob === 'string' && /(^|[\\/])\.\.([\\/]|$)/.test(args.glob)) {
    throw new Error('"glob" не може да съдържа ".."')
  }
  const maxResults = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults) ? args.maxResults : DEFAULT_MAX_RESULTS
  return getDumpLock(client.dumpDir).read(async () => {
    const result = await searchDump(dumpRoot(client), {
      pattern: args.pattern as string,
      regex: args.regex === true,
      glob: args.glob as string | undefined,
      maxResults,
    })
    const out: Record<string, unknown> = {
      client: client.id,
      pattern: args.pattern,
      found: result.matches.length,
      filesSearched: result.filesSearched,
      truncated: result.truncated,
    }
    if (result.truncated) out.note = 'Има още съвпадения. Стеснете търсенето с glob или увеличете maxResults.'
    if (result.timedOut) {
      out.timedOut = true
      out.note = 'Търсенето е спряно по време и резултатът е непълен. Стеснете го с glob (напр. "*.bsl" или "Documents/**").'
    }
    out.matches = result.matches
    return json(out)
  })
}

export async function handleReadObject(args: Args): Promise<string> {
  const config = loadConfig()
  const client = requireClient(config, args.client)
  if (typeof args.path !== 'string') throw new Error('Параметърът "path" е задължителен')
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  return getDumpLock(client.dumpDir).read(async () =>
    json({
      client: client.id,
      ...(await readDumpObject(client.dumpDir, { path: args.path as string, offset: num(args.offset), limit: num(args.limit) })),
    }),
  )
}

/** Всички пароли от конфигурацията, за изчистване на съобщенията за грешка. Не хвърля. */
function allSecrets(): string[] {
  try {
    return loadConfig().clients.flatMap(clientSecrets)
  } catch {
    return []
  }
}

/** Обвива handler: грешките стават JSON с поле error, с изчистени пароли. */
function safe(handler: (args: Args) => Promise<string> | string): (args: Args) => Promise<string> {
  return async (args) => {
    try {
      return await handler(args)
    } catch (err) {
      const message = redact(err instanceof Error ? err.message : String(err), allSecrets())
      const payload: Record<string, unknown> = { error: message }
      if (err instanceof ClientBusyError) payload.runningJobId = err.jobId
      return json(payload)
    }
  }
}

export const toolHandlers: Record<string, (args: Args) => Promise<string>> = {
  list_clients: safe(handleListClients),
  find_client: safe(handleFindClient),
  get_web_url: safe(handleGetWebUrl),
  repo_update: safe(handleRepoUpdate),
  dump_config: safe(handleDumpConfig),
  update_and_dump: safe(handleUpdateAndDump),
  load_config: safe(handleLoadConfig),
  update_db_config: safe(handleUpdateDbConfig),
  job_status: safe(handleJobStatus),
  cancel_job: safe(handleCancelJob),
  list_objects: safe(handleListObjects),
  search_config: safe(handleSearchConfig),
  read_object: safe(handleReadObject),
}

const clientParam = { type: 'string', description: 'id на клиента (или име/alias, ако е еднозначно)' }

export const toolDefinitions = [
  {
    name: 'list_clients',
    description:
      'Списък на клиентите от конфигурацията: id, име, aliases, вид на базата, версия на платформата, има ли хранилище, dumpDir, адрес на уеб приложението (webUrl), дата на последния експорт и разрешено ли е зареждане от файлове (allowLoad) и обновяване на конфигурацията на БД (allowUpdateDb). Без пароли.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'find_client',
    description: 'Намира клиент по id, име или alias (напр. името му в DAVID), без значение от главни/малки букви.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Име, alias или id на клиента' } },
      required: ['name'],
    },
  },
  {
    name: 'get_web_url',
    description:
      'Адресът, на който е публикувано уеб приложението на базата (webUrl от конфигурацията), по име на клиента (id, име, alias) или по име на базата. Връща webUrl: null, ако адресът не е описан.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Име, alias или id на клиента, или името на базата' } },
      required: ['name'],
    },
  },
  {
    name: 'repo_update',
    description:
      'Обновява конфигурацията на базата от хранилището (/ConfigurationRepositoryUpdateCfg -force). Не обновява конфигурацията на БД. Стартира задача и връща jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        version: { type: ['integer', 'string'], description: 'Номер на версия от хранилището (-v). По подразбиране последната.' },
        revised: { type: 'boolean', description: 'Взима и захванатите обекти от хранилището (-revised)' },
      },
      required: ['client'],
    },
  },
  {
    name: 'dump_config',
    description:
      'Експортира конфигурацията във файлове (/DumpConfigToFiles, XML + .bsl) и извлича кода на модулите на обикновените форми от Form.bin. Ако клиентът има хранилище, първо взима последната конфигурация от него; при неуспешно обновяване експортът не се пуска. Стартира задача и връща jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        mode: {
          type: 'string',
          enum: ['incremental', 'full'],
          description: 'incremental: само променените обекти (преминава на full, ако няма предишен експорт); full: целият експорт наново',
        },
        skipRepoUpdate: {
          type: 'boolean',
          description: 'true: без обновяване от хранилището преди експорта. Ползвайте само ако изрично е поискано.',
        },
      },
      required: ['client', 'mode'],
    },
  },
  {
    name: 'update_and_dump',
    description:
      'Обновяване от хранилището и експорт като една задача. Ако обновяването не успее, експортът не се пуска. Връща jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        mode: { type: 'string', enum: ['incremental', 'full'], description: 'Режим на експорта; по подразбиране incremental' },
      },
      required: ['client'],
    },
  },
  {
    name: 'load_config',
    description:
      'Зарежда конфигурацията от файловете в dumpDir в основната конфигурация на базата (/LoadConfigFromFiles) — обратното на dump_config. Презаписва конфигурацията в базата. Без files зареждането е пълно; с files се зареждат само изброените файлове (-listFile), напр. променените по git status / git diff --name-only. Не обновява конфигурацията на БД (за това е update_db_config) и не пише в хранилище. Само за клиенти с allowLoad: true и без repository. Стартира задача и връща jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'По избор: пътища спрямо dumpDir (файлове или папки) — зареждат се само те. За всяка форма автоматично се добавят XML на обекта-собственик и всички файлове на формата. Липсващите (изтрити) файлове се пропускат и се връщат в missing; изтриване на обект минава само с пълно зареждане.',
        },
      },
      required: ['client'],
    },
  },
  {
    name: 'update_db_config',
    description:
      'Обновява конфигурацията на базата данни от основната конфигурация (/UpdateDBCfg) — същото като F7 в Конфигуратора. Преструктурира таблиците на базата и иска никой да не работи в нея. Пуска се само когато потребителят изрично го поиска, обикновено след load_config или repo_update. Само за клиенти с allowUpdateDb: true; клиентът се подава точно. Стартира задача и връща jobId.',
    inputSchema: {
      type: 'object',
      properties: { client: clientParam },
      required: ['client'],
    },
  },
  {
    name: 'job_status',
    description:
      'Състояние на задача (queued/running/succeeded/failed/cancelled/timeout/unknown), начало, продължителност, exit code, последните редове от лога и разпознатата причина за грешка.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string', description: 'id на задачата' } },
      required: ['jobId'],
    },
  },
  {
    name: 'cancel_job',
    description: 'Спира процеса на изпълняваща се задача.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string', description: 'id на задачата' } },
      required: ['jobId'],
    },
  },
  {
    name: 'list_objects',
    description:
      'Обектите на конфигурацията от Configuration.xml в експорта (справочници, документи, регистри…), по желание само от един тип.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        type: { type: 'string', description: 'Тип: Catalog, Document, InformationRegister… или „Справочници“, „Документи“…' },
      },
      required: ['client'],
    },
  },
  {
    name: 'search_config',
    description:
      'Търсене в експорта на клиента (код и XML): файл, ред и контекст ±2 реда. Не различава главни/малки букви. Включва кода на обикновените форми.',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        pattern: { type: 'string', description: 'Текст за търсене (или регулярен израз, ако regex=true)' },
        regex: { type: 'boolean', description: 'pattern е регулярен израз' },
        glob: { type: 'string', description: 'Ограничение по файл, напр. "*.bsl", "Documents/**", "**/ObjectModule.bsl"' },
        maxResults: { type: 'integer', description: `Максимален брой резултати (по подразбиране ${DEFAULT_MAX_RESULTS})` },
      },
      required: ['client', 'pattern'],
    },
  },
  {
    name: 'read_object',
    description:
      'Чете файл от експорта (път спрямо dumpDir) или изброява папка. Големите файлове се четат на части с offset/limit. За .bin връща само размера (и пътя до извлечения модул при Form.bin).',
    inputSchema: {
      type: 'object',
      properties: {
        client: clientParam,
        path: { type: 'string', description: 'Път спрямо папката на експорта, напр. "Catalogs/Контрагенти/Ext/ObjectModule.bsl"' },
        offset: { type: 'integer', description: 'Първи ред за четене, от 1' },
        limit: { type: 'integer', description: 'Брой редове (по подразбиране 500, най-много 2000)' },
      },
      required: ['client', 'path'],
    },
  },
] as const
