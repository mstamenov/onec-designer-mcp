import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProcessProbe, ProcessRunner } from '../src/designer/runner.js'
import type { ClientConfig, DesignerConfig } from '../src/types.js'

const END = 0x7fffffff
const hex = (n: number) => n.toString(16).padStart(8, '0')

function block(docSize: number, data: Buffer, next = END): Buffer {
  return Buffer.concat([Buffer.from(`\r\n${hex(docSize)} ${hex(data.length)} ${hex(next)} \r\n`, 'latin1'), data])
}

/**
 * Сглобява контейнер във формата на Form.bin. С `splitBodies` данните на всеки файл се
 * разделят на два свързани блока, както платформата прави при по-големи файлове.
 */
export function packContainer(files: Record<string, Buffer>, options: { splitBodies?: boolean } = {}): Buffer {
  const names = Object.keys(files)
  const tocData = Buffer.alloc(names.length * 12)
  const parts: Buffer[] = []
  let offset = 16 + 31 + tocData.length

  names.forEach((name, i) => {
    const header = Buffer.concat([Buffer.alloc(20), Buffer.from(name, 'utf16le'), Buffer.alloc(4)])
    const headerAddr = offset
    parts.push(block(header.length, header))
    offset += 31 + header.length

    const body = files[name]
    const bodyAddr = offset
    if (options.splitBodies && body.length > 1) {
      const half = Math.floor(body.length / 2)
      const first = body.subarray(0, half)
      const second = body.subarray(half)
      const secondAddr = offset + 31 + first.length
      parts.push(block(body.length, first, secondAddr), block(0, second))
      offset += 31 + first.length + 31 + second.length
    } else {
      parts.push(block(body.length, body))
      offset += 31 + body.length
    }

    tocData.writeUInt32LE(headerAddr, i * 12)
    tocData.writeUInt32LE(bodyAddr, i * 12 + 4)
    tocData.writeUInt32LE(END, i * 12 + 8)
  })

  const head = Buffer.alloc(16)
  head.writeUInt32LE(END, 0)
  head.writeUInt32LE(0x200, 4)
  return Buffer.concat([head, block(tocData.length, tocData), ...parts])
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf])

/** Form.bin на обикновена форма с даден код на модула. */
export function formBin(moduleText: string, options: { splitBodies?: boolean } = {}): Buffer {
  return packContainer(
    { form: Buffer.from('{26,{16,{0}}}', 'utf-8'), module: Buffer.concat([BOM, Buffer.from(moduleText, 'utf-8')]) },
    options,
  )
}

export function tempDir(prefix = 'onec-designer-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

/** Записва файлове (път → съдържание) под `root`. */
export function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
}

export const SECRET_DB = 'Tajna-Parola-123'
export const SECRET_REPO = 'Repo-Parola-456'

export function testClient(root: string, overrides: Partial<ClientConfig> = {}): ClientConfig {
  return {
    id: 'example',
    name: 'Пример',
    aliases: ['Пример ЕООД'],
    platformVersion: '8.3.25.1286',
    infobase: { file: 'D:\\Bases\\Example Test' },
    auth: { user: 'Админ', password: SECRET_DB },
    repository: { path: 'tcp://repo-server/Example', user: 'RepoUser', password: SECRET_REPO },
    dumpDir: join(root, 'dumps', 'example'),
    ...overrides,
  }
}

/** Конфигурация с фалшива „инсталирана“ платформа под `root`. */
export function testConfig(root: string, clients?: ClientConfig[]): DesignerConfig {
  const platformDir = join(root, 'platform')
  writeTree(platformDir, { '8.3.25.1286/bin/1cv8.exe': '' })
  return {
    platformDirs: [platformDir],
    workDir: join(root, 'work'),
    defaultTimeoutMinutes: 30,
    clients: clients ?? [testClient(root)],
  }
}

export interface FakeRun {
  exitCode?: number | null
  /** Какво „1С“ записва в лога (/Out). */
  log?: string | Buffer
  /** Файлове, които „експортът“ създава в папката след /DumpConfigToFiles. */
  files?: Record<string, string | Buffer>
  /** true: процесът не свършва сам, а чака kill(). */
  hang?: boolean
  spawnError?: string
}

export interface FakeRunner {
  runner: ProcessRunner
  calls: { exe: string; args: string[] }[]
}

const valueAfter = (args: string[], key: string) => {
  const i = args.indexOf(key)
  return i >= 0 ? args[i + 1] : undefined
}

/** Заместител на 1cv8.exe: за всяко стартиране `script` казва какво да се случи. */
export function fakeRunner(script: (args: string[], callIndex: number) => FakeRun): FakeRunner {
  const calls: { exe: string; args: string[] }[] = []
  const runner: ProcessRunner = (exe, args) => {
    const index = calls.length
    calls.push({ exe, args })
    const run = script(args, index)
    let finish: (exit: { exitCode: number | null; spawnError?: string }) => void = () => {}
    const done = new Promise<{ exitCode: number | null; spawnError?: string }>((resolve) => {
      finish = resolve
    })
    const complete = () => {
      const log = valueAfter(args, '/Out')
      if (log && run.log !== undefined) writeFileSync(log, run.log)
      const dumpDir = valueAfter(args, '/DumpConfigToFiles')
      if (dumpDir && run.files) writeTree(dumpDir, run.files)
      finish({ exitCode: run.exitCode ?? 0, spawnError: run.spawnError })
    }
    if (run.spawnError) finish({ exitCode: null, spawnError: run.spawnError })
    else if (!run.hang) setTimeout(complete, 5)
    return { pid: 4242 + index, done, kill: () => finish({ exitCode: 1 }) }
  }
  return { runner, calls }
}

export function fakeProbe(alive: Set<number> = new Set()): ProcessProbe & { killed: number[] } {
  const killed: number[] = []
  return {
    killed,
    isDesignerAlive: async (pid) => alive.has(pid),
    kill: async (pid) => {
      killed.push(pid)
      alive.delete(pid)
    },
  }
}

/** Минимален успешен експорт: Configuration.xml, ConfigDumpInfo.xml и по желание още файлове. */
export function dumpFiles(extra: Record<string, string | Buffer> = {}): Record<string, string | Buffer> {
  return {
    'Configuration.xml': CONFIGURATION_XML,
    'ConfigDumpInfo.xml': '<ConfigDumpInfo/>',
    ...extra,
  }
}

export const CONFIGURATION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" version="2.10">
  <Configuration uuid="00000000-0000-0000-0000-000000000001">
    <Properties>
      <Name>ТестоваКонфигурация</Name>
    </Properties>
    <ChildObjects>
      <Language>Български</Language>
      <CommonModule>ОбщиФункции</CommonModule>
      <CommonModule>РаботаСДокументи</CommonModule>
      <Catalog>Контрагенти</Catalog>
      <Catalog>Номенклатура</Catalog>
      <Catalog>Валути</Catalog>
      <Document>Фактура</Document>
      <InformationRegister>ЦениНаНоменклатура</InformationRegister>
    </ChildObjects>
  </Configuration>
</MetaDataObject>
`
