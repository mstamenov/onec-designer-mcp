import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ClientBusyError, JobManager } from '../src/jobs.js'
import { dumpJob, repoUpdateJob, updateAndDumpJob } from '../src/operations.js'
import { DUMP_META_FILE, type DesignerConfig, type JobRecord } from '../src/types.js'
import {
  cleanup,
  dumpFiles,
  fakeProbe,
  fakeRunner,
  formBin,
  SECRET_DB,
  SECRET_REPO,
  tempDir,
  testClient,
  testConfig,
  writeTree,
  type FakeRun,
} from './helpers.js'

const MODULE = 'Процедура ПриОткрытии()\r\nКрайПроцедура\r\n'
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const bgLog = (text: string) => Buffer.concat([UTF8_BOM, Buffer.from(text, 'utf-8')])

interface Setup {
  root: string
  config: DesignerConfig
  manager: JobManager
  calls: { exe: string; args: string[] }[]
}

function setup(script: (args: string[], index: number) => FakeRun): Setup {
  const root = tempDir()
  const config = testConfig(root)
  const fake = fakeRunner(script)
  const manager = new JobManager(config.workDir, { runner: fake.runner, probe: fakeProbe() })
  return { root, config, manager, calls: fake.calls }
}

async function finish(manager: JobManager, job: JobRecord): Promise<JobRecord> {
  await manager.whenDone(job.id)
  return manager.get(job.id)!
}

const isDump = (args: string[]) => args.includes('/DumpConfigToFiles')
const targetOf = (args: string[]) => args[args.indexOf('/DumpConfigToFiles') + 1]

test('пълен експорт: в нова папка до dumpDir, после смяна; модулите на формите са извлечени', async () => {
  const s = setup(() => ({
    log: bgLog('Връзка с хранилището на конфиуграцията не е зададена\r\n'),
    files: dumpFiles({ 'Catalogs/К/Forms/Форма/Ext/Form.bin': formBin(MODULE) }),
  }))
  try {
    const client = s.config.clients[0]
    // Стар експорт с файл на обект, който вече е изтрит от конфигурацията.
    writeTree(client.dumpDir, { 'Catalogs/Изтрит.xml': '<old/>', 'ConfigDumpInfo.xml': '<old/>' })

    const started = await s.manager.start(dumpJob(s.config, client, 'full'))
    assert.equal(started.status, 'running')
    const job = await finish(s.manager, started)

    assert.equal(job.status, 'succeeded')
    assert.equal(job.exitCode, 0)
    // Експортът е писан във временна папка, не направо в dumpDir.
    assert.notEqual(targetOf(s.calls[0].args), client.dumpDir)
    assert.ok(targetOf(s.calls[0].args).startsWith(`${client.dumpDir}.tmp-`))
    assert.ok(!s.calls[0].args.includes('-update'))

    assert.ok(!existsSync(join(client.dumpDir, 'Catalogs/Изтрит.xml')), 'файловете на изтрити обекти не остават')
    assert.ok(existsSync(join(client.dumpDir, 'Configuration.xml')))
    assert.match(readFileSync(join(client.dumpDir, 'Catalogs/К/Forms/Форма/Ext/Form/Module.bsl'), 'utf-8'), /ПриОткрытии/)
    // Няма останали временни папки.
    assert.deepEqual(readdirSync(dirname(client.dumpDir)), ['example'])

    const meta = JSON.parse(readFileSync(join(client.dumpDir, DUMP_META_FILE), 'utf-8'))
    assert.equal(meta.mode, 'full')
    assert.equal(meta.repositoryVersion, null)
    assert.deepEqual(meta.formModules, { extracted: 1, failed: 0 })
    assert.ok(typeof meta.durationSeconds === 'number' && !Number.isNaN(Date.parse(meta.exportedAt)))

    // Редът за хранилището при експорт е предупреждение, не грешка.
    assert.deepEqual(job.warnings, ['Връзка с хранилището на конфиуграцията не е зададена'])
    assert.equal((job.result as any).formModules.extracted, 1)
  } finally {
    cleanup(s.root)
  }
})

test('неуспешен пълен експорт оставя стария експорт непокътнат', async () => {
  const s = setup(() => ({
    exitCode: 1,
    log: bgLog('Потребителя на ИБ не е идентифициран\r\n'),
    files: { 'Configuration.xml': '<half-written/>' },
  }))
  try {
    const client = s.config.clients[0]
    writeTree(client.dumpDir, { 'Configuration.xml': '<old/>', 'ConfigDumpInfo.xml': '<old/>' })

    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, client, 'full')))
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'auth_failed')
    assert.equal(job.exitCode, 1)
    assert.equal(readFileSync(join(client.dumpDir, 'Configuration.xml'), 'utf-8'), '<old/>')
    assert.deepEqual(readdirSync(dirname(client.dumpDir)), ['example'], 'недовършената папка е изтрита')
  } finally {
    cleanup(s.root)
  }
})

test('exit code 0 без Configuration.xml в експорта е неуспех', async () => {
  const s = setup(() => ({ exitCode: 0, log: '', files: { 'readme.txt': 'нищо' } }))
  try {
    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full')))
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'dump_incomplete')
    assert.ok(!existsSync(s.config.clients[0].dumpDir))
  } finally {
    cleanup(s.root)
  }
})

test('incremental: без предишен експорт преминава на full и го отбелязва', async () => {
  const s = setup(() => ({ files: dumpFiles() }))
  try {
    const client = s.config.clients[0]
    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, client, 'incremental')))
    assert.equal(job.status, 'succeeded')
    assert.ok(!s.calls[0].args.includes('-update'))
    assert.equal((job.result as any).mode, 'full')
    assert.equal((job.result as any).requestedMode, 'incremental')
    assert.match(job.notes.join(' '), /пълен експорт вместо incremental/)
    assert.equal(JSON.parse(readFileSync(join(client.dumpDir, DUMP_META_FILE), 'utf-8')).mode, 'full')
  } finally {
    cleanup(s.root)
  }
})

test('incremental: с предишен експорт пише направо в dumpDir с -update -force', async () => {
  const s = setup(() => ({ files: { 'Catalogs/К/Forms/Форма/Ext/Form.bin': formBin(MODULE) } }))
  try {
    const client = s.config.clients[0]
    writeTree(client.dumpDir, dumpFiles({ 'Catalogs/Стар.xml': '<keep/>' }))

    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, client, 'incremental')))
    assert.equal(job.status, 'succeeded')
    assert.equal(targetOf(s.calls[0].args), client.dumpDir)
    const i = s.calls[0].args.indexOf('-Format')
    assert.deepEqual(s.calls[0].args.slice(i, i + 4), ['-Format', 'Hierarchical', '-update', '-force'])
    assert.ok(existsSync(join(client.dumpDir, 'Catalogs/Стар.xml')))
    assert.ok(existsSync(join(client.dumpDir, 'Catalogs/К/Forms/Форма/Ext/Form/Module.bsl')))
    assert.equal((job.result as any).mode, 'incremental')
  } finally {
    cleanup(s.root)
  }
})

test('повреден Form.bin не проваля експорта, а дава предупреждение', async () => {
  const s = setup(() => ({ files: dumpFiles({ 'CommonForms/Лоша/Ext/Form.bin': 'не е контейнер' }) }))
  try {
    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full')))
    assert.equal(job.status, 'succeeded')
    assert.match(job.warnings.join(' '), /1 обикновени форми не са разопаковани.*CommonForms\/Лоша\/Ext\/Form\.bin/)
  } finally {
    cleanup(s.root)
  }
})

test('repo_update: успех и запомнена версия, която влиза в метаданните на следващия експорт', async () => {
  const s = setup((args) => (isDump(args) ? { files: dumpFiles() } : { log: '' }))
  try {
    const client = s.config.clients[0]
    const update = await finish(s.manager, await s.manager.start(repoUpdateJob(s.config, client, { version: '57' })))
    assert.equal(update.status, 'succeeded')
    assert.deepEqual(update.result, { repositoryVersion: '57' })
    const i = s.calls[0].args.indexOf('/ConfigurationRepositoryUpdateCfg')
    assert.deepEqual(s.calls[0].args.slice(i, i + 4), ['/ConfigurationRepositoryUpdateCfg', '-v', '57', '-force'])

    await finish(s.manager, await s.manager.start(dumpJob(s.config, client, 'full')))
    assert.equal(JSON.parse(readFileSync(join(client.dumpDir, DUMP_META_FILE), 'utf-8')).repositoryVersion, '57')
  } finally {
    cleanup(s.root)
  }
})

test('repo_update: „не е свързана с хранилище“ е неуспех дори при код 0', async () => {
  const s = setup(() => ({ exitCode: 0, log: bgLog('Връзка с хранилището на конфиуграцията не е зададена\r\n') }))
  try {
    const job = await finish(s.manager, await s.manager.start(repoUpdateJob(s.config, s.config.clients[0], {})))
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'repository_not_bound')
  } finally {
    cleanup(s.root)
  }
})

test('update_and_dump: двете стъпки последователно в една задача', async () => {
  const s = setup((args) => (isDump(args) ? { files: dumpFiles() } : { log: 'Обновяването завърши\r\n' }))
  try {
    const client = s.config.clients[0]
    const job = await finish(s.manager, await s.manager.start(updateAndDumpJob(s.config, client, 'incremental')))
    assert.equal(job.status, 'succeeded')
    assert.deepEqual(job.steps.map((st) => st.name), ['repo_update', 'dump_config'])
    assert.equal(s.calls.length, 2)
    assert.ok(existsSync(join(client.dumpDir, 'Configuration.xml')))
    // Общият лог съдържа и двете стъпки.
    const log = readFileSync(job.logPath, 'utf-8')
    assert.match(log, /=== repo_update: код 0 ===\nОбновяването завърши/)
    assert.match(log, /=== dump_config: код 0 ===/)
  } finally {
    cleanup(s.root)
  }
})

test('update_and_dump: при неуспешно обновяване експортът не се пуска', async () => {
  const s = setup((args) =>
    isDump(args) ? { files: dumpFiles() } : { exitCode: 1, log: bgLog('Объект захвачен в хранилище\r\n') },
  )
  try {
    const client = s.config.clients[0]
    const job = await finish(s.manager, await s.manager.start(updateAndDumpJob(s.config, client, 'full')))
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'objects_locked')
    assert.equal(s.calls.length, 1, '1cv8.exe е стартиран само за обновяването')
    assert.deepEqual(job.steps.map((st) => st.name), ['repo_update'])
    assert.ok(!existsSync(client.dumpDir))
  } finally {
    cleanup(s.root)
  }
})

test('операции с хранилище искат описано хранилище', () => {
  const root = tempDir()
  try {
    const config = testConfig(root, [testClient(root, { repository: undefined })])
    assert.throws(() => repoUpdateJob(config, config.clients[0], {}), /хранилище/)
    assert.throws(() => updateAndDumpJob(config, config.clients[0], 'full'), /хранилище/)
  } finally {
    cleanup(root)
  }
})

test('една задача на клиент: втората се отказва с id-то на текущата', async () => {
  const s = setup(() => ({ hang: true }))
  try {
    const other = testClient(s.root, { id: 'sample', name: 'Образец', aliases: [], dumpDir: join(s.root, 'dumps', 'sample') })
    s.config.clients.push(other)
    const first = await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full'))

    await assert.rejects(
      s.manager.start(repoUpdateJob(s.config, s.config.clients[0], {})),
      (err: unknown) => err instanceof ClientBusyError && err.jobId === first.id && err.message.includes(first.id),
    )
    // Друг клиент не е блокиран.
    const second = await s.manager.start(dumpJob(s.config, other, 'full'))
    assert.equal(second.status, 'running')

    await s.manager.cancel(first.id)
    await s.manager.cancel(second.id)
    await finish(s.manager, first)
    await finish(s.manager, second)
    // След края клиентът е свободен.
    const again = await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full'))
    await s.manager.cancel(again.id)
    await finish(s.manager, again)
  } finally {
    cleanup(s.root)
  }
})

test('cancel_job спира процеса; старият експорт остава', async () => {
  const s = setup(() => ({ hang: true }))
  try {
    const client = s.config.clients[0]
    writeTree(client.dumpDir, { 'Configuration.xml': '<old/>' })
    const started = await s.manager.start(dumpJob(s.config, client, 'full'))
    // Отказът идва веднага, още докато командата се подготвя: процесът пак трябва да бъде спрян.
    const outcome = await s.manager.cancel(started.id)
    assert.equal(outcome.cancelled, true)
    const job = await finish(s.manager, started)
    assert.equal(job.status, 'cancelled')
    assert.equal(job.pid, undefined)
    assert.equal(readFileSync(join(client.dumpDir, 'Configuration.xml'), 'utf-8'), '<old/>')
    assert.deepEqual(readdirSync(dirname(client.dumpDir)), ['example'])

    assert.equal((await s.manager.cancel(started.id)).cancelled, false)
    assert.equal((await s.manager.cancel('няма-такава')).cancelled, false)
  } finally {
    cleanup(s.root)
  }
})

test('таймаут: процесът се спира и задачата е timeout', async () => {
  const s = setup(() => ({ hang: true }))
  try {
    const spec = dumpJob(s.config, s.config.clients[0], 'full')
    const job = await finish(s.manager, await s.manager.start({ ...spec, timeoutMs: 30 }))
    assert.equal(job.status, 'timeout')
    assert.match(job.error!.message, /таймаута/)
    assert.ok(!existsSync(s.config.clients[0].dumpDir))
  } finally {
    cleanup(s.root)
  }
})

test('липсващ 1cv8.exe при стартиране: platform_not_found', async () => {
  const s = setup(() => ({ spawnError: 'ENOENT' }))
  try {
    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full')))
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'platform_not_found')
  } finally {
    cleanup(s.root)
  }
})

test('паролите не попадат в jobs.json, в лога на задачата или в записа ѝ', async () => {
  // „1С“ повтаря командния ред в лога си, заедно с паролите.
  const s = setup((args) => ({ exitCode: 1, log: `Грешка при изпълнение на: ${args.join(' ')}\r\n` }))
  try {
    const client = s.config.clients[0]
    const job = await finish(s.manager, await s.manager.start(repoUpdateJob(s.config, client, {})))
    assert.equal(job.status, 'failed')

    // Истинският процес получава паролите…
    assert.ok(s.calls[0].args.includes(SECRET_DB) && s.calls[0].args.includes(SECRET_REPO))
    // …но никъде другаде ги няма.
    const stored = readFileSync(join(s.config.workDir, 'jobs.json'), 'utf-8')
    const log = readFileSync(job.logPath, 'utf-8')
    const tail = s.manager.logTail(job).join('\n')
    for (const text of [stored, log, tail, JSON.stringify(job)]) {
      assert.ok(!text.includes(SECRET_DB), 'парола за базата')
      assert.ok(!text.includes(SECRET_REPO), 'парола за хранилището')
    }
    assert.match(job.steps[0].command, /\/P \*\*\*/)
    assert.match(job.steps[0].command, /\/ConfigurationRepositoryP \*\*\*/)
    assert.match(log, /\*\*\*/)
    // Суровият лог на 1С е изтрит след прехвърлянето.
    assert.deepEqual(readdirSync(dirname(job.logPath)), [`${job.id}.log`])
  } finally {
    cleanup(s.root)
  }
})

test('логът е в workDir\\logs\\<client>\\<jobId>.log, а командата е с /Out към него', async () => {
  const s = setup(() => ({ files: dumpFiles(), log: 'готово' }))
  try {
    const job = await finish(s.manager, await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full')))
    assert.equal(job.logPath, join(s.config.workDir, 'logs', 'example', `${job.id}.log`))
    const out = s.calls[0].args[s.calls[0].args.indexOf('/Out') + 1]
    assert.equal(dirname(out), dirname(job.logPath))
    assert.ok(s.calls[0].args.includes('/DisableStartupMessages') && s.calls[0].args.includes('/DisableStartupDialogs'))
    assert.deepEqual(s.manager.logTail(job), ['=== dump_config: код 0 ===', 'готово'])
  } finally {
    cleanup(s.root)
  }
})

test('след рестарт: задачите се помнят, а останалите „running“ стават unknown', async () => {
  const s = setup(() => ({ files: dumpFiles() }))
  try {
    const done = await finish(s.manager, await s.manager.start(dumpJob(s.config, s.config.clients[0], 'full')))

    // Симулираме срив по време на задача: в jobs.json остава запис „running“ с PID.
    const stateFile = join(s.config.workDir, 'jobs.json')
    const state = JSON.parse(readFileSync(stateFile, 'utf-8'))
    state.jobs.push({ ...done, id: 'crashed-job', status: 'running', pid: 777, finishedAt: undefined, warnings: [], notes: [] })
    writeFileSync(stateFile, JSON.stringify(state))

    const alive = new Set([777])
    const probe = fakeProbe(alive)
    const restarted = new JobManager(s.config.workDir, { runner: fakeRunner(() => ({ files: dumpFiles() })).runner, probe })

    assert.equal(restarted.get(done.id)!.status, 'succeeded')
    const crashed = restarted.get('crashed-job')!
    assert.equal(crashed.status, 'unknown')
    assert.match(crashed.notes.join(' '), /рестартиран/)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf-8')).jobs.at(-1).status, 'unknown')

    // Докато старият 1cv8.exe е жив, клиентът остава зает.
    await assert.rejects(
      restarted.start(dumpJob(s.config, s.config.clients[0], 'full')),
      (err: unknown) => err instanceof ClientBusyError && err.jobId === 'crashed-job',
    )
    // cancel_job го спира и освобождава клиента.
    assert.equal((await restarted.cancel('crashed-job')).cancelled, true)
    assert.deepEqual(probe.killed, [777])
    const next = await restarted.start(dumpJob(s.config, s.config.clients[0], 'full'))
    assert.equal((await finish(restarted, next)).status, 'succeeded')
  } finally {
    cleanup(s.root)
  }
})

test('след рестарт: ако старият процес вече го няма, клиентът е свободен', async () => {
  const root = tempDir()
  try {
    const config = testConfig(root)
    mkdirSync(config.workDir, { recursive: true })
    writeFileSync(
      join(config.workDir, 'jobs.json'),
      JSON.stringify({
        jobs: [{ id: 'old', clientId: 'example', kind: 'dump_config', status: 'running', pid: 999, createdAt: '2026-01-01T00:00:00Z', logPath: 'x', steps: [], warnings: [], notes: [] }],
      }),
    )
    const manager = new JobManager(config.workDir, { runner: fakeRunner(() => ({ files: dumpFiles() })).runner, probe: fakeProbe() })
    assert.equal(manager.get('old')!.status, 'unknown')
    const job = await manager.start(dumpJob(config, config.clients[0], 'full'))
    await manager.whenDone(job.id)
    assert.equal(manager.get(job.id)!.status, 'succeeded')
  } finally {
    cleanup(root)
  }
})
