import type { ClientConfig } from '../types.js'

/**
 * Аргументите за `1cv8.exe DESIGNER` като масив (без shell) и маскирано копие за показване.
 *
 * Тук са САМО четирите позволени операции: обновяване от хранилището, експорт във файлове,
 * зареждане от файлове и обновяване на конфигурацията на БД (/UpdateDBCfg, отделна команда).
 * Нищо, което записва в хранилището, не се строи.
 */
export interface DesignerCommand {
  args: string[]
  /** Същите аргументи, но със `***` на мястото на паролите. */
  maskedArgs: string[]
}

export const MASK = '***'

/** Ключовете, чиято следваща стойност е парола. */
const SECRET_SWITCHES = new Set(['/p', '/configurationrepositoryp'])

export function maskArgs(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    out.push(args[i])
    if (SECRET_SWITCHES.has(args[i].toLowerCase()) && i + 1 < args.length) {
      out.push(MASK)
      i++
    }
  }
  return out
}

/** Командата за показване: стойностите с интервали са в кавички, паролите са `***`. */
export function formatCommand(exe: string, maskedArgs: readonly string[]): string {
  const quote = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)
  return [quote(exe), ...maskedArgs.map(quote)].join(' ')
}

function connectionArgs(client: ClientConfig): string[] {
  const args: string[] = ['DESIGNER']
  if ('file' in client.infobase) args.push('/F', client.infobase.file)
  else args.push('/S', `${client.infobase.server}\\${client.infobase.ref}`)

  if (client.auth) {
    if ('os' in client.auth) {
      args.push('/WA+')
    } else {
      args.push('/N', client.auth.user)
      if (client.auth.password) args.push('/P', client.auth.password)
    }
  }
  args.push('/DisableStartupMessages', '/DisableStartupDialogs')
  return args
}

function finish(args: string[], logPath: string): DesignerCommand {
  args.push('/Out', logPath)
  return { args, maskedArgs: maskArgs(args) }
}

export interface RepoUpdateOptions {
  /** Номер на версия от хранилището (-v). */
  version?: string
  /** -revised: взима и захванатите от потребителя обекти от хранилището. */
  revised?: boolean
}

export function buildRepoUpdateArgs(client: ClientConfig, logPath: string, options: RepoUpdateOptions = {}): DesignerCommand {
  if (!client.repository) throw new Error(`За клиент "${client.id}" не е описано хранилище (repository)`)
  if (options.version !== undefined && !/^\d+$/.test(options.version)) {
    throw new Error('"version" трябва да е номер на версия от хранилището (цяло число)')
  }
  const args = connectionArgs(client)
  args.push('/ConfigurationRepositoryF', client.repository.path, '/ConfigurationRepositoryN', client.repository.user)
  if (client.repository.password) args.push('/ConfigurationRepositoryP', client.repository.password)
  args.push('/ConfigurationRepositoryUpdateCfg')
  if (options.version !== undefined) args.push('-v', options.version)
  if (options.revised) args.push('-revised')
  args.push('-force')
  return finish(args, logPath)
}

export interface DumpOptions {
  /** true: `-update -force` (само променените обекти). */
  incremental: boolean
}

export function buildDumpArgs(client: ClientConfig, targetDir: string, logPath: string, options: DumpOptions): DesignerCommand {
  const args = connectionArgs(client)
  args.push('/DumpConfigToFiles', targetDir, '-Format', 'Hierarchical')
  if (options.incremental) args.push('-update', '-force')
  return finish(args, logPath)
}

/**
 * Зареждане на файловете от `sourceDir` в основната конфигурация. Без /UpdateDBCfg.
 * С `listFile` (текстов файл със списък пътища) се зареждат само изброените файлове.
 */
export function buildLoadArgs(client: ClientConfig, sourceDir: string, logPath: string, listFile?: string): DesignerCommand {
  const args = connectionArgs(client)
  args.push('/LoadConfigFromFiles', sourceDir)
  if (listFile !== undefined) args.push('-listFile', listFile)
  args.push('-Format', 'Hierarchical')
  return finish(args, logPath)
}

/**
 * Обновяване на конфигурацията на БД (F7 в Конфигуратора): основната конфигурация става
 * конфигурация на БД и таблиците се преструктурират. Само /UpdateDBCfg, без допълнителни ключове.
 */
export function buildUpdateDbArgs(client: ClientConfig, logPath: string): DesignerCommand {
  const args = connectionArgs(client)
  args.push('/UpdateDBCfg')
  return finish(args, logPath)
}

/** Паролите на клиента, за да се изчистят от всеки текст, който се връща навън. */
export function clientSecrets(client: ClientConfig): string[] {
  const secrets: string[] = []
  if (client.auth && 'password' in client.auth && client.auth.password) secrets.push(client.auth.password)
  if (client.repository?.password) secrets.push(client.repository.password)
  return secrets
}

/**
 * Заменя паролите в произволен текст (лог, съобщение за грешка) със `***`.
 * Много къси пароли не се заменят, за да не се повреди целият текст; те така или иначе
 * не попадат в лога на 1С, а в командата се маскират по позиция от maskArgs.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) {
    if (s.length >= 4) out = out.split(s).join(MASK)
  }
  return out
}
