export type InfobaseConfig = { file: string } | { server: string; ref: string }

export type AuthConfig = { os: true } | { user: string; password: string }

export interface RepositoryConfig {
  path: string
  user: string
  password: string
}

export interface ClientConfig {
  id: string
  name: string
  aliases: string[]
  /** Версия на платформата, напр. "8.3.25.1286". Ако липсва, се ползва общият platformPath. */
  platformVersion?: string
  infobase: InfobaseConfig
  auth?: AuthConfig
  repository?: RepositoryConfig
  dumpDir: string
  /** true: разрешено е `load_config` да презаписва основната конфигурация на тази база. */
  allowLoad?: boolean
  /** Адресът, на който е публикувано уеб приложението на базата, напр. http://localhost:8088/Base. */
  webUrl?: string
  /** true: разрешено е `update_db_config` да обновява конфигурацията на БД на тази база (/UpdateDBCfg). */
  allowUpdateDb?: boolean
}

export interface DesignerConfig {
  /** Папки с инсталирани платформи: <папка>\<версия>\bin\1cv8.exe */
  platformDirs: string[]
  /** Пълен път до 1cv8.exe за клиентите без platformVersion. */
  platformPath?: string
  workDir: string
  defaultTimeoutMinutes: number
  clients: ClientConfig[]
}

export type DumpMode = 'incremental' | 'full'

export type JobKind = 'repo_update' | 'dump_config' | 'update_and_dump' | 'load_config' | 'update_db_config'

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timeout' | 'unknown'

export type ErrorCode =
  | 'infobase_locked'
  | 'auth_failed'
  | 'repository_auth_failed'
  | 'repository_not_bound'
  | 'repository_bound'
  | 'objects_locked'
  | 'infobase_not_found'
  | 'platform_not_found'
  | 'dump_incomplete'
  | 'unknown_error'

export interface ErrorReason {
  code: ErrorCode
  message: string
}

export interface JobStepRecord {
  name: 'repo_update' | 'dump_config' | 'load_config' | 'update_db_config'
  /** Изпълнената команда с маскирани пароли. */
  command: string
  startedAt?: string
  finishedAt?: string
  exitCode?: number | null
}

/** Записът за задача, който се пази в workDir\jobs.json. Не съдържа пароли. */
export interface JobRecord {
  id: string
  clientId: string
  kind: JobKind
  status: JobStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  pid?: number
  exitCode?: number | null
  logPath: string
  steps: JobStepRecord[]
  error?: ErrorReason
  warnings: string[]
  notes: string[]
  result?: Record<string, unknown>
}

/** Метаданни за последния успешен експорт: dumpDir\.onec-designer.json */
export interface DumpMeta {
  exportedAt: string
  mode: DumpMode
  repositoryVersion: string | null
  /** true: експортът е направен веднага след успешно обновяване от хранилището, в същата задача. */
  updatedFromRepository: boolean
  /** Кога базата е обновена последно от хранилището през този сървър; null, ако никога. */
  repositoryUpdatedAt: string | null
  durationSeconds: number
  formModules: { extracted: number; failed: number }
}

export const DUMP_META_FILE = '.onec-designer.json'
