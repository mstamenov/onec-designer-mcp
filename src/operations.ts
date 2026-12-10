import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { resolvePlatformExe } from './config.js'
import {
  buildDumpArgs,
  buildLoadArgs,
  buildRepoUpdateArgs,
  buildUpdateDbArgs,
  clientSecrets,
  type RepoUpdateOptions,
} from './designer/args.js'
import { extractFormModules } from './dump/form-modules.js'
import type { LoadList } from './dump/load-list.js'
import { getDumpLock } from './dump/lock.js'
import { StepError, type JobSpec, type StepSpec } from './jobs.js'
import { DUMP_META_FILE, type ClientConfig, type DesignerConfig, type DumpMeta, type DumpMode } from './types.js'

const MAX_LISTED_FAILURES = 20

interface ClientState {
  /** Версията от хранилището след последното успешно обновяване; null, ако не е била подадена. */
  repositoryVersion: string | null
  updatedAt: string
}

function clientStatePath(config: DesignerConfig, client: ClientConfig): string {
  return join(config.workDir, 'clients', `${client.id}.json`)
}

function readClientState(config: DesignerConfig, client: ClientConfig): ClientState | null {
  try {
    return JSON.parse(readFileSync(clientStatePath(config, client), 'utf-8')) as ClientState
  } catch {
    return null
  }
}

/** Метаданните за последния успешен експорт на клиента, или null. */
export function readDumpMeta(client: ClientConfig): DumpMeta | null {
  try {
    return JSON.parse(readFileSync(join(client.dumpDir, DUMP_META_FILE), 'utf-8')) as DumpMeta
  } catch {
    return null
  }
}

function timeoutMs(config: DesignerConfig): number {
  return config.defaultTimeoutMinutes * 60_000
}

function repoUpdateStep(config: DesignerConfig, client: ClientConfig, exe: string, options: RepoUpdateOptions): StepSpec {
  return {
    name: 'repo_update',
    exe,
    prepare: (_ctx, rawLog) => buildRepoUpdateArgs(client, rawLog, options),
    onSuccess: async (ctx) => {
      const state: ClientState = { repositoryVersion: options.version ?? null, updatedAt: new Date().toISOString() }
      mkdirSync(dirname(clientStatePath(config, client)), { recursive: true })
      writeFileSync(clientStatePath(config, client), JSON.stringify(state, null, 2))
      ctx.setResult({ repositoryVersion: state.repositoryVersion })
    },
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Преименуване с няколко опита: антивирус или индексиране може за миг да държат папката. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 8 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
      await sleep(250 * (attempt + 1))
    }
  }
}

/** Остатъци от прекъснати пълни експорти: `<dumpDir>.tmp-*` и `<dumpDir>.old-*`. */
async function removeStaleSiblings(dumpDir: string): Promise<void> {
  const parent = dirname(dumpDir)
  const prefix = basename(dumpDir).toLowerCase()
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch {
    return
  }
  for (const name of names) {
    const lower = name.toLowerCase()
    if (lower.startsWith(`${prefix}.tmp-`) || lower.startsWith(`${prefix}.old-`)) {
      await rm(join(parent, name), { recursive: true, force: true }).catch(() => {})
    }
  }
}

function dumpStep(
  config: DesignerConfig,
  client: ClientConfig,
  exe: string,
  requested: DumpMode,
  updatedInThisJob: boolean,
): StepSpec {
  const { dumpDir } = client
  let mode: DumpMode = requested
  let target = dumpDir
  let tmpDir: string | null = null
  let startedAt = Date.now()

  return {
    name: 'dump_config',
    exe,
    prepare: async (ctx, rawLog) => {
      startedAt = Date.now()
      const hasPrevious = existsSync(join(dumpDir, 'ConfigDumpInfo.xml'))
      mode = requested === 'incremental' && hasPrevious ? 'incremental' : 'full'
      if (requested === 'incremental' && !hasPrevious) {
        ctx.note('В dumpDir няма ConfigDumpInfo.xml (няма предишен експорт), затова е направен пълен експорт вместо incremental.')
      }
      if (mode === 'full') {
        // Пълният експорт отива в нова папка до dumpDir; старата се заменя само при успех.
        await removeStaleSiblings(dumpDir)
        tmpDir = `${dumpDir}.tmp-${ctx.job.id}`
        mkdirSync(tmpDir, { recursive: true })
        target = tmpDir
      } else {
        target = dumpDir
      }
      return buildDumpArgs(client, target, rawLog, { incremental: mode === 'incremental' })
    },
    onSuccess: async (ctx) => {
      if (!existsSync(join(target, 'Configuration.xml'))) {
        throw new StepError({
          code: 'dump_incomplete',
          message: '1cv8.exe завърши без грешка, но в експорта няма Configuration.xml.',
        })
      }

      const modules = await extractFormModules(target, { onlyChanged: mode === 'incremental' })
      if (modules.failed.length) {
        ctx.warn(
          `${modules.failed.length} обикновени форми не са разопаковани и кодът им няма да се намира при търсене: ` +
            modules.failed
              .slice(0, MAX_LISTED_FAILURES)
              .map((f) => `${f.path} (${f.error})`)
              .join('; ') +
            (modules.failed.length > MAX_LISTED_FAILURES ? '; …' : ''),
        )
      }

      const durationSeconds = Math.round((Date.now() - startedAt) / 1000)
      const clientState = readClientState(config, client)
      const meta: DumpMeta = {
        exportedAt: new Date().toISOString(),
        mode,
        repositoryVersion: clientState?.repositoryVersion ?? null,
        updatedFromRepository: updatedInThisJob,
        repositoryUpdatedAt: clientState?.updatedAt ?? null,
        durationSeconds,
        formModules: { extracted: modules.extracted, failed: modules.failed.length },
      }
      writeFileSync(join(target, DUMP_META_FILE), JSON.stringify(meta, null, 2))

      if (tmpDir) {
        const fresh = tmpDir
        const old = `${dumpDir}.old-${ctx.job.id}`
        await getDumpLock(dumpDir).write(async () => {
          const hadOld = existsSync(dumpDir)
          if (hadOld) await renameWithRetry(dumpDir, old)
          try {
            await renameWithRetry(fresh, dumpDir)
          } catch (err) {
            if (hadOld) await renameWithRetry(old, dumpDir).catch(() => {})
            throw err
          }
        })
        tmpDir = null
        await rm(old, { recursive: true, force: true }).catch(() => {
          ctx.warn(`Старият експорт не можа да се изтрие: ${old}`)
        })
      }

      ctx.setResult({
        mode,
        requestedMode: requested,
        updatedFromRepository: updatedInThisJob,
        dumpDir,
        durationSeconds,
        formModules: {
          ordinaryForms: modules.total,
          extracted: modules.extracted,
          upToDate: modules.upToDate,
          withoutCode: modules.empty,
          failed: modules.failed.length,
        },
      })
    },
    onFailure: async () => {
      // Старият експорт остава непокътнат; маха се само недовършената нова папка.
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function baseSpec(config: DesignerConfig, client: ClientConfig): Pick<JobSpec, 'clientId' | 'timeoutMs' | 'secrets'> {
  return { clientId: client.id, timeoutMs: timeoutMs(config), secrets: clientSecrets(client) }
}

export function repoUpdateJob(config: DesignerConfig, client: ClientConfig, options: RepoUpdateOptions): JobSpec {
  if (!client.repository) throw new Error(`За клиент "${client.id}" не е описано хранилище (repository) в конфигурацията`)
  const exe = resolvePlatformExe(config, client)
  return { ...baseSpec(config, client), kind: 'repo_update', steps: [repoUpdateStep(config, client, exe, options)] }
}

/** Само експорт, без обновяване от хранилището. */
export function dumpJob(config: DesignerConfig, client: ClientConfig, mode: DumpMode): JobSpec {
  const exe = resolvePlatformExe(config, client)
  return { ...baseSpec(config, client), kind: 'dump_config', steps: [dumpStep(config, client, exe, mode, false)] }
}

/** Трите проверки преди зареждане от файлове. Хвърлят, преди да има задача, за да не се стартира нищо. */
export function assertLoadAllowed(client: ClientConfig): void {
  if (client.allowLoad !== true) {
    throw new Error(
      `За клиент "${client.id}" зареждането от файлове не е разрешено. Добавете "allowLoad": true за клиента в config.json.`,
    )
  }
  if (client.repository) {
    throw new Error(
      `Клиент "${client.id}" има описано хранилище (repository); в база, вързана към хранилище, не се зарежда от файлове.`,
    )
  }
  const { dumpDir } = client
  if (!existsSync(join(dumpDir, 'Configuration.xml'))) {
    throw new Error(`В ${dumpDir} няма Configuration.xml; няма какво да се зареди.`)
  }
}

/**
 * Зареждане на файловете от dumpDir в основната конфигурация на базата. Конфигурацията на БД не се обновява.
 * Без `list` зареждането е пълно; с `list` се зареждат само файловете от него (-listFile).
 */
export function loadJob(config: DesignerConfig, client: ClientConfig, list?: LoadList): JobSpec {
  assertLoadAllowed(client)
  if (list && list.files.length === 0) throw new Error('Списъкът с файлове за зареждане е празен.')
  const { dumpDir } = client
  const exe = resolvePlatformExe(config, client)
  let startedAt = Date.now()
  let listFile: string | null = null
  const removeListFile = () => {
    if (listFile) rmSync(listFile, { force: true })
    listFile = null
  }
  const step: StepSpec = {
    name: 'load_config',
    exe,
    prepare: (ctx, rawLog) => {
      startedAt = Date.now()
      if (!list) return buildLoadArgs(client, dumpDir, rawLog)
      // Временният списък е до лога на задачата: UTF-8 без BOM, по един пълен път на ред.
      listFile = join(dirname(rawLog), `${ctx.job.id}.load-list.txt`)
      writeFileSync(listFile, list.files.map((f) => join(dumpDir, f)).join('\r\n') + '\r\n', 'utf-8')
      return buildLoadArgs(client, dumpDir, rawLog, listFile)
    },
    onSuccess: async (ctx) => {
      removeListFile()
      ctx.setResult({
        dumpDir,
        partial: !!list,
        ...(list ? { filesLoaded: list.files.length } : {}),
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        dbConfigUpdated: false,
        note: list
          ? 'Изброените файлове са заредени в основната конфигурация. Изтрити обекти не се махат при частично зареждане. Конфигурацията на БД не е обновена — направете го с update_db_config или от Конфигуратора (F7).'
          : 'Файловете са заредени в основната конфигурация. Конфигурацията на БД не е обновена — направете го с update_db_config или от Конфигуратора (F7).',
      })
    },
    onFailure: async (ctx) => {
      removeListFile()
      if (ctx.job.status === 'cancelled' || ctx.job.status === 'timeout') {
        ctx.warn('Зареждането е прекъснато; основната конфигурация на базата може да е заредена частично. Пуснете load_config отново.')
      }
    },
  }
  return { ...baseSpec(config, client), kind: 'load_config', steps: [step] }
}

/**
 * Обновяване на конфигурацията на БД (F7): основната конфигурация се прилага върху базата данни.
 * Проверката за allowUpdateDb хвърля тук, преди да има задача, за да не се стартира нищо.
 */
export function updateDbJob(config: DesignerConfig, client: ClientConfig): JobSpec {
  if (client.allowUpdateDb !== true) {
    throw new Error(
      `За клиент "${client.id}" обновяването на конфигурацията на БД не е разрешено. Добавете "allowUpdateDb": true за клиента в config.json.`,
    )
  }
  const exe = resolvePlatformExe(config, client)
  let startedAt = Date.now()
  const step: StepSpec = {
    name: 'update_db_config',
    exe,
    prepare: (_ctx, rawLog) => {
      startedAt = Date.now()
      return buildUpdateDbArgs(client, rawLog)
    },
    onSuccess: async (ctx) => {
      ctx.setResult({
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        dbConfigUpdated: true,
        note: 'Конфигурацията на БД е обновена от основната конфигурация.',
      })
    },
    onFailure: async (ctx) => {
      if (ctx.job.status === 'cancelled' || ctx.job.status === 'timeout') {
        ctx.warn(
          'Обновяването на конфигурацията на БД е прекъснато по средата на преструктурирането. Отворете базата в Конфигуратора и проверете състоянието ѝ, преди да пуснете update_db_config отново.',
        )
      }
    },
  }
  return { ...baseSpec(config, client), kind: 'update_db_config', steps: [step] }
}

/** Обновяване и експорт като една задача. Ако обновяването не успее, експортът не се пуска. */
export function updateAndDumpJob(config: DesignerConfig, client: ClientConfig, mode: DumpMode): JobSpec {
  if (!client.repository) throw new Error(`За клиент "${client.id}" не е описано хранилище (repository) в конфигурацията`)
  const exe = resolvePlatformExe(config, client)
  return {
    ...baseSpec(config, client),
    kind: 'update_and_dump',
    steps: [repoUpdateStep(config, client, exe, {}), dumpStep(config, client, exe, mode, true)],
  }
}
