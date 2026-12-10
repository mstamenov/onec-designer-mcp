import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isErrorPayload, setJobManagerOptions, toolDefinitions, toolHandlers } from '../src/handlers.js'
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
import type { ClientConfig } from '../src/types.js'

const MODULE = 'Процедура ПриОткрытии()\r\n\tПроверитьЕИК();\r\nКрайПроцедура\r\n'

/** Пуска `run` с конфигурация във временен файл и фалшив 1cv8.exe. */
async function withServer(
  script: (args: string[], index: number) => FakeRun,
  run: (ctx: {
    root: string
    call: (tool: string, args?: Record<string, unknown>) => Promise<any>
    raw: string[]
    calls: { exe: string; args: string[] }[]
  }) => Promise<void>,
  extraClients: (root: string) => ClientConfig[] = () => [],
): Promise<void> {
  const root = tempDir()
  const saved = process.env.ONEC_DESIGNER_CONFIG
  const config = testConfig(root, [
    testClient(root),
    testClient(root, {
      id: 'sample',
      name: 'Образец',
      aliases: ['Sample Ltd'],
      infobase: { server: '1c-server', ref: 'SAMPLE' },
      auth: { os: true },
      repository: undefined,
      dumpDir: join(root, 'dumps', 'sample'),
    }),
    testClient(root, {
      id: 'gitbase',
      name: 'Гит база',
      aliases: [],
      repository: undefined,
      allowLoad: true,
      allowUpdateDb: true,
      infobase: { file: 'D:\\Bases\\Git_Base' },
      webUrl: 'http://localhost:8088/GitTest',
      dumpDir: join(root, 'dumps', 'gitbase'),
    }),
    ...extraClients(root),
  ])
  const configPath = join(root, 'config.json')
  writeFileSync(configPath, JSON.stringify(config))
  process.env.ONEC_DESIGNER_CONFIG = configPath
  const fake = fakeRunner(script)
  setJobManagerOptions({ runner: fake.runner, probe: fakeProbe() })
  const raw: string[] = []
  try {
    await run({
      root,
      raw,
      calls: fake.calls,
      call: async (tool, args = {}) => {
        const text = await toolHandlers[tool](args)
        raw.push(text)
        return JSON.parse(text)
      },
    })
  } finally {
    if (saved === undefined) delete process.env.ONEC_DESIGNER_CONFIG
    else process.env.ONEC_DESIGNER_CONFIG = saved
    setJobManagerOptions({})
    cleanup(root)
  }
}

async function waitFor(call: (tool: string, args?: Record<string, unknown>) => Promise<any>, jobId: string): Promise<any> {
  for (let i = 0; i < 400; i++) {
    const status = await call('job_status', { jobId })
    if (status.status !== 'running' && status.status !== 'queued') return status
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('задачата не приключи')
}

const okDump = () => ({
  files: dumpFiles({
    'Catalogs/Контрагенти/Forms/Форма/Ext/Form.bin': formBin(MODULE),
    'Catalogs/Контрагенти/Ext/ObjectModule.bsl': '\uFEFFФункция ПроверитьЕИК()\r\nКонецФункции\r\n',
  }),
})

test('инструментите са точно тринадесетте; няма инструмент за произволна команда', () => {
  const names = toolDefinitions.map((t) => t.name)
  assert.deepEqual(names, [
    'list_clients',
    'find_client',
    'get_web_url',
    'repo_update',
    'dump_config',
    'update_and_dump',
    'load_config',
    'update_db_config',
    'job_status',
    'cancel_job',
    'list_objects',
    'search_config',
    'read_object',
  ])
  assert.deepEqual(Object.keys(toolHandlers), names)
})

test('list_clients и find_client: описват клиента без пароли', async () => {
  await withServer(okDump, async ({ call }) => {
    const list = await call('list_clients')
    assert.equal(list.count, 3)
    assert.deepEqual(list.clients[0], {
      id: 'example',
      name: 'Пример',
      aliases: ['Пример ЕООД'],
      platformVersion: '8.3.25.1286',
      infobase: { type: 'file', path: 'D:\\Bases\\Example Test' },
      auth: 'user',
      hasRepository: true,
      dumpDir: list.clients[0].dumpDir,
      lastDump: null,
      webUrl: null,
      allowLoad: false,
      allowUpdateDb: false,
    })
    assert.equal(list.clients[2].id, 'gitbase')
    assert.equal(list.clients[2].allowLoad, true)
    assert.equal(list.clients[2].allowUpdateDb, true)
    assert.deepEqual(list.clients[1].infobase, { type: 'server', server: '1c-server', ref: 'SAMPLE' })
    assert.equal(list.clients[1].auth, 'os')
    assert.equal(list.clients[1].hasRepository, false)

    const found = await call('find_client', { name: 'пример еоод' })
    assert.equal(found.found, 1)
    assert.equal(found.matches[0].id, 'example')
    assert.equal(found.matches[0].matchedBy, 'alias')
    assert.equal((await call('find_client', { name: 'непознат' })).found, 0)
  })
})

test('от експорт до търсене и четене през инструментите', async () => {
  await withServer(okDump, async ({ call }) => {
    const start = await call('dump_config', { client: 'Пример', mode: 'incremental' })
    assert.equal(start.status, 'running')
    assert.ok(start.jobId)

    const status = await waitFor(call, start.jobId)
    assert.equal(status.status, 'succeeded')
    assert.equal(status.exitCode, 0)
    assert.equal(status.result.mode, 'full')
    assert.ok(Array.isArray(status.logTail))
    assert.ok(typeof status.durationSeconds === 'number')

    const list = await call('list_clients')
    assert.equal(list.clients[0].lastDump.mode, 'full')

    const objects = await call('list_objects', { client: 'example', type: 'Справочници' })
    assert.deepEqual(objects.types, [{ type: 'Catalog', dir: 'Catalogs', count: 3, names: ['Контрагенти', 'Номенклатура', 'Валути'] }])
    assert.equal((await call('list_objects', { client: 'example' })).totalObjects, 8)
    assert.match((await call('list_objects', { client: 'example', type: 'Отчети' })).error, /Няма обекти от тип/)

    // Кодът на обикновената форма се намира, защото модулът ѝ е извлечен от Form.bin.
    const search = await call('search_config', { client: 'example', pattern: 'ПроверитьЕИК' })
    assert.deepEqual(
      search.matches.map((m: any) => m.file).sort(),
      ['Catalogs/Контрагенти/Ext/ObjectModule.bsl', 'Catalogs/Контрагенти/Forms/Форма/Ext/Form/Module.bsl'],
    )

    const module = await call('read_object', { client: 'example', path: 'Catalogs/Контрагенти/Forms/Форма/Ext/Form/Module.bsl' })
    assert.match(module.content, /Процедура ПриОткрытии/)
    const bin = await call('read_object', { client: 'example', path: 'Catalogs/Контрагенти/Forms/Форма/Ext/Form.bin' })
    assert.equal(bin.binary, true)
    assert.equal(bin.modulePath, 'Catalogs/Контрагенти/Forms/Форма/Ext/Form/Module.bsl')
  })
})

test('search_config и read_object не излизат извън dumpDir на клиента', async () => {
  await withServer(okDump, async ({ call, root }) => {
    await waitFor(call, (await call('dump_config', { client: 'example', mode: 'full' })).jobId)
    writeTree(root, { 'dumps/secret.txt': 'тайна' })

    for (const path of ['../secret.txt', '..\\secret.txt', join(root, 'config.json'), 'C:\\Windows\\win.ini', '/etc/passwd']) {
      const result = await call('read_object', { client: 'example', path })
      assert.ok(result.error, path)
      assert.equal(result.content, undefined)
    }
    assert.match((await call('search_config', { client: 'example', pattern: 'x', glob: '../**' })).error, /"\.\."/)
    // Клиент без експорт: ясна грешка, не чужда папка.
    assert.match((await call('search_config', { client: 'sample', pattern: 'x' })).error, /dump_config/)
    assert.match((await call('read_object', { client: 'sample', path: 'Configuration.xml' })).error, /dump_config/)
  })
})

test('втора задача за същия клиент връща грешка с id-то на текущата', async () => {
  await withServer(
    () => ({ hang: true }),
    async ({ call }) => {
      const first = await call('dump_config', { client: 'example', mode: 'full' })
      const second = await call('update_and_dump', { client: 'example' })
      assert.match(second.error, new RegExp(first.jobId))
      assert.equal(second.runningJobId, first.jobId)

      const cancelled = await call('cancel_job', { jobId: first.jobId })
      assert.equal(cancelled.cancelled, true)
      assert.equal((await waitFor(call, first.jobId)).status, 'cancelled')
    },
  )
})

test('невалидни параметри дават грешка, не стартират нищо', async () => {
  await withServer(okDump, async ({ call }) => {
    assert.match((await call('dump_config', { client: 'example' })).error, /mode/)
    assert.match((await call('dump_config', { client: 'example', mode: 'everything' })).error, /incremental/)
    assert.match((await call('dump_config', { client: 'няма', mode: 'full' })).error, /Няма клиент/)
    assert.match((await call('repo_update', { client: 'example', version: '5; /LoadCfg' })).error, /цяло число/)
    assert.match((await call('repo_update', { client: 'sample' })).error, /хранилище/)
    assert.match((await call('job_status', { jobId: 'няма-такава' })).error, /Няма задача/)
    assert.match((await call('search_config', { client: 'example' })).error, /pattern/)
  })
})

test('паролите не се връщат от нито един инструмент, и при грешка', async () => {
  // „1С“ повтаря командния ред (с паролите) в лога и завършва с грешка.
  const script = (args: string[]): FakeRun =>
    args.includes('/DumpConfigToFiles') ? okDump() : { exitCode: 1, log: `Грешка: ${args.join(' ')}\r\n` }
  await withServer(script, async ({ root, call, raw }) => {
    await call('list_clients')
    await call('find_client', { name: 'Пример' })
    const update = await call('repo_update', { client: 'example', version: 12, revised: true })
    const failed = await waitFor(call, update.jobId)
    assert.equal(failed.status, 'failed')
    assert.match(failed.steps[0].command, /\/P \*\*\* /)
    assert.match(failed.steps[0].command, /-v 12 -revised -force/)
    assert.ok(failed.errorReason.message)

    const dump = await call('dump_config', { client: 'example', mode: 'full', skipRepoUpdate: true })
    assert.equal((await waitFor(call, dump.jobId)).status, 'succeeded')
    await call('cancel_job', { jobId: dump.jobId })
    await call('list_objects', { client: 'example' })
    await call('search_config', { client: 'example', pattern: 'Парола' })
    await call('read_object', { client: 'example', path: 'Configuration.xml' })
    await call('read_object', { client: 'example', path: '../../config.json' })
    await call('load_config', { client: 'example' })
    writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
    const load = await call('load_config', { client: 'gitbase' })
    const loadFailed = await waitFor(call, load.jobId)
    assert.equal(loadFailed.status, 'failed')
    assert.match(loadFailed.steps[0].command, /\/P \*\*\* /)

    assert.ok(raw.length >= 10)
    for (const text of raw) {
      assert.ok(!text.includes(SECRET_DB), `парола за базата в: ${text.slice(0, 200)}`)
      assert.ok(!text.includes(SECRET_REPO), `парола за хранилището в: ${text.slice(0, 200)}`)
    }
  })
})

test('липсваща конфигурация: грешка с указание, а не срив', async () => {
  const saved = process.env.ONEC_DESIGNER_CONFIG
  process.env.ONEC_DESIGNER_CONFIG = join(tempDir(), 'няма.json')
  try {
    const text = await toolHandlers.list_clients({})
    assert.ok(isErrorPayload(text))
    assert.match(JSON.parse(text).error, /config\.example\.json/)
  } finally {
    if (saved === undefined) delete process.env.ONEC_DESIGNER_CONFIG
    else process.env.ONEC_DESIGNER_CONFIG = saved
  }
})

test('job_status на успешна задача не се брои за грешка', () => {
  assert.equal(isErrorPayload(JSON.stringify({ jobId: 'x', status: 'failed', errorReason: { code: 'auth_failed' } })), false)
  assert.equal(isErrorPayload(JSON.stringify({ error: 'нещо' })), true)
})

const isUpdate = (args: string[]) => args.includes('/ConfigurationRepositoryUpdateCfg')
const isDumpRun = (args: string[]) => args.includes('/DumpConfigToFiles')

test('dump_config на клиент с хранилище първо взима последната конфигурация от него', async () => {
  await withServer(okDump, async ({ call, calls }) => {
    const start = await call('dump_config', { client: 'example', mode: 'full' })
    assert.equal(start.repoUpdate, true)
    assert.equal(start.kind, 'update_and_dump')
    const status = await waitFor(call, start.jobId)
    assert.equal(status.status, 'succeeded')
    assert.deepEqual(status.steps.map((s: any) => s.name), ['repo_update', 'dump_config'])
    // Редът е важен: първо хранилището, после експортът.
    assert.equal(calls.length, 2)
    assert.ok(isUpdate(calls[0].args) && !isDumpRun(calls[0].args))
    assert.ok(isDumpRun(calls[1].args) && !isUpdate(calls[1].args))

    const last = (await call('list_clients')).clients[0].lastDump
    assert.equal(last.updatedFromRepository, true)
    assert.ok(!Number.isNaN(Date.parse(last.repositoryUpdatedAt)))
    assert.ok(Date.parse(last.repositoryUpdatedAt) <= Date.parse(last.exportedAt))
  })
})

test('dump_config: ако обновяването от хранилището не успее, експортът не се пуска', async () => {
  const script = (args: string[]): FakeRun =>
    isDumpRun(args) ? okDump() : { exitCode: 1, log: 'Грешка при заключването на информационната база за конфигуриране.' }
  await withServer(script, async ({ call, calls }) => {
    const status = await waitFor(call, (await call('dump_config', { client: 'example', mode: 'full' })).jobId)
    assert.equal(status.status, 'failed')
    assert.equal(status.errorReason.code, 'infobase_locked')
    assert.equal(calls.length, 1)
    assert.ok(isUpdate(calls[0].args))
    assert.equal((await call('list_clients')).clients[0].lastDump, null)
  })
})

test('dump_config: skipRepoUpdate и клиент без хранилище експортират без обновяване, и това се казва', async () => {
  await withServer(okDump, async ({ call, calls }) => {
    const skipped = await call('dump_config', { client: 'example', mode: 'full', skipRepoUpdate: true })
    assert.equal(skipped.repoUpdate, false)
    assert.match(skipped.note, /пропуснато/)
    assert.equal((await waitFor(call, skipped.jobId)).status, 'succeeded')
    assert.equal((await call('list_clients')).clients[0].lastDump.updatedFromRepository, false)

    const noRepo = await call('dump_config', { client: 'sample', mode: 'full' })
    assert.equal(noRepo.repoUpdate, false)
    assert.match(noRepo.note, /няма описано хранилище/)
    assert.equal((await waitFor(call, noRepo.jobId)).status, 'succeeded')

    assert.ok(calls.every((c) => isDumpRun(c.args) && !isUpdate(c.args)))
  })
})

test('load_config: зарежда от dumpDir, без обновяване на БД и без хранилище', async () => {
  await withServer(
    () => ({ log: 'Готово\r\n' }),
    async ({ root, call, calls }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      const started = await call('load_config', { client: 'gitbase' })
      assert.equal(started.kind, 'load_config')
      const status = await waitFor(call, started.jobId)
      assert.equal(status.status, 'succeeded')
      assert.equal(status.steps[0].name, 'load_config')
      assert.equal(status.result.dbConfigUpdated, false)
      assert.equal(status.result.dumpDir, join(root, 'dumps', 'gitbase'))
      assert.match(status.result.note, /Конфигурацията на БД не е обновена/)
      assert.equal(calls.length, 1)
      const args = calls[0].args
      assert.equal(args[args.indexOf('/LoadConfigFromFiles') + 1], join(root, 'dumps', 'gitbase'))
      assert.ok(!args.some((a) => /updatedbcfg|configurationrepository/i.test(a)))
    },
  )
})

test('load_config с files: -listFile със списък от пълни пътища, формата е допълнена', async () => {
  let listPath = ''
  let listText = ''
  await withServer(
    (args) => {
      listPath = args[args.indexOf('-listFile') + 1]
      listText = readFileSync(listPath, 'utf-8')
      return { log: 'Готово\r\n' }
    },
    async ({ root, call, calls }) => {
      const dumpDir = join(root, 'dumps', 'gitbase')
      writeTree(
        dumpDir,
        dumpFiles({
          'Catalogs/Контрагенти.xml': '<x/>',
          'Catalogs/Контрагенти/Forms/ФормаЕлемент.xml': '<x/>',
          'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.xml': '<x/>',
          'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl': MODULE,
          'CommonModules/Общи/Ext/Module.bsl': MODULE,
        }),
      )
      const started = await call('load_config', {
        client: 'gitbase',
        files: ['CommonModules/Общи/Ext/Module.bsl', 'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl', 'Catalogs/Изтрит.xml'],
      })
      assert.equal(started.partial, true)
      assert.equal(started.files.length, 5)
      assert.deepEqual([...started.addedForForms].sort(), [
        'Catalogs/Контрагенти.xml',
        'Catalogs/Контрагенти/Forms/ФормаЕлемент.xml',
        'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.xml',
      ])
      assert.deepEqual(started.missing, ['Catalogs/Изтрит.xml'])
      assert.match(started.note, /пълно зареждане/)

      const status = await waitFor(call, started.jobId)
      assert.equal(status.status, 'succeeded')
      assert.equal(status.result.partial, true)
      assert.equal(status.result.filesLoaded, 5)
      assert.equal(status.result.dbConfigUpdated, false)

      const args = calls[0].args
      assert.deepEqual(args.slice(args.indexOf('/LoadConfigFromFiles'), args.indexOf('/Out')), [
        '/LoadConfigFromFiles',
        dumpDir,
        '-listFile',
        listPath,
        '-Format',
        'Hierarchical',
      ])
      assert.ok(!listText.startsWith('\uFEFF'))
      assert.deepEqual(
        listText.trim().split('\r\n'),
        started.files.map((f: string) => join(dumpDir, f)),
      )
      // Временният списък се маха след задачата.
      assert.equal(existsSync(listPath), false)
    },
  )
})

test('load_config с files: невалиден или безполезен списък не стартира нищо', async () => {
  await withServer(
    () => ({}),
    async ({ root, call, calls }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      writeTree(join(root, 'dumps', 'sample'), dumpFiles())
      assert.match((await call('load_config', { client: 'gitbase', files: 'Configuration.xml' })).error, /списък/)
      assert.match((await call('load_config', { client: 'gitbase', files: [] })).error, /празен/)
      assert.match((await call('load_config', { client: 'gitbase', files: ['Configuration.xml', 5] })).error, /списък/)
      assert.match((await call('load_config', { client: 'gitbase', files: ['..\\sample\\Configuration.xml'] })).error, /\.\./)
      const nothing = await call('load_config', { client: 'gitbase', files: ['Catalogs/Няма.xml', 'ConfigDumpInfo.xml'] })
      assert.match(nothing.error, /нито един файл/)
      assert.deepEqual(nothing.missing, ['Catalogs/Няма.xml'])
      assert.equal(nothing.ignored[0].path, 'ConfigDumpInfo.xml')
      // Проверката за allowLoad е преди списъка.
      assert.match((await call('load_config', { client: 'sample', files: ['Configuration.xml'] })).error, /не е разрешено/)
      assert.equal(calls.length, 0)
    },
  )
})

test('load_config: трите отказа не стартират нищо', async () => {
  await withServer(
    () => ({}),
    async ({ root, call, calls }) => {
      writeTree(join(root, 'dumps', 'sample'), dumpFiles())
      writeTree(join(root, 'dumps', 'example'), dumpFiles())
      writeTree(join(root, 'dumps', 'withrepo'), dumpFiles())
      assert.match((await call('load_config', { client: 'sample' })).error, /не е разрешено.*allowLoad/)
      // И хранилище, и без флаг: първа е проверката за флага.
      assert.match((await call('load_config', { client: 'example' })).error, /не е разрешено/)
      assert.match((await call('load_config', { client: 'withrepo' })).error, /има описано хранилище/)
      assert.match((await call('load_config', { client: 'gitbase' })).error, /няма Configuration\.xml/)
      assert.match((await call('load_config', {})).error, /client/)
      assert.equal(calls.length, 0)
    },
    (root) => [
      testClient(root, { id: 'withrepo', name: 'С хранилище', aliases: [], allowLoad: true, dumpDir: join(root, 'dumps', 'withrepo') }),
    ],
  )
})

test('load_config: отворен Конфигуратор дава infobase_locked', async () => {
  await withServer(
    () => ({ exitCode: 1, log: 'Грешка при заключването на информационната база за конфигуриране\r\n' }),
    async ({ root, call }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      const started = await call('load_config', { client: 'gitbase' })
      const status = await waitFor(call, started.jobId)
      assert.equal(status.status, 'failed')
      assert.equal(status.errorReason.code, 'infobase_locked')
      assert.equal(status.warnings, undefined)
    },
  )
})

test('load_config: код 0 с ред „Грешка“ в лога е неуспех', async () => {
  await withServer(
    () => ({ exitCode: 0, log: 'Грешка при зареждане на файл Catalogs/X.xml\r\n' }),
    async ({ root, call }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      const started = await call('load_config', { client: 'gitbase' })
      const status = await waitFor(call, started.jobId)
      assert.equal(status.status, 'failed')
      assert.match(status.errorReason.message, /Catalogs\/X\.xml/)
      assert.equal(status.result, undefined)
    },
  )
})

test('load_config: отказ по средата предупреждава за частично зареждане; клиентът е зает дотогава', async () => {
  await withServer(
    () => ({ hang: true }),
    async ({ root, call }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      const first = await call('load_config', { client: 'gitbase' })
      assert.equal((await call('load_config', { client: 'gitbase' })).runningJobId, first.jobId)
      assert.equal((await call('dump_config', { client: 'gitbase', mode: 'full' })).runningJobId, first.jobId)

      assert.equal((await call('cancel_job', { jobId: first.jobId })).cancelled, true)
      const status = await waitFor(call, first.jobId)
      assert.equal(status.status, 'cancelled')
      assert.ok(status.warnings.some((w: string) => /заредена частично/.test(w)))
    },
  )
})

test('load_config: клиентът се подава точно; приблизително съвпадение не зарежда нищо', async () => {
  await withServer(
    () => ({ log: 'Готово\r\n' }),
    async ({ root, call, calls }) => {
      writeTree(join(root, 'dumps', 'gitbase'), dumpFiles())
      assert.match((await call('load_config', { client: 'gitbase-2' })).error, /точно/)
      assert.match((await call('load_config', { client: 'гит' })).error, /точно/)
      assert.equal(calls.length, 0)
      // Точно име, без значение от регистъра, е достатъчно.
      const started = await call('load_config', { client: 'гит база' })
      assert.equal(started.client, 'gitbase')
      assert.equal((await waitFor(call, started.jobId)).status, 'succeeded')
    },
  )
})

test('update_db_config: само /UpdateDBCfg, без хранилище и без зареждане', async () => {
  await withServer(
    () => ({ log: 'Обновяването на конфигурацията завърши успешно\r\n' }),
    async ({ call, calls }) => {
      const started = await call('update_db_config', { client: 'gitbase' })
      assert.equal(started.kind, 'update_db_config')
      const status = await waitFor(call, started.jobId)
      assert.equal(status.status, 'succeeded')
      assert.equal(status.steps[0].name, 'update_db_config')
      assert.equal(status.result.dbConfigUpdated, true)
      assert.match(status.steps[0].command, /\/P \*\*\* /)
      assert.equal(calls.length, 1)
      const args = calls[0].args
      assert.ok(args.includes('/UpdateDBCfg'))
      assert.ok(!args.some((a) => /loadconfig|dumpconfig|configurationrepository|loadcfg|restoreib/i.test(a)))
    },
  )
})

test('update_db_config: без allowUpdateDb или с неточно име не стартира нищо', async () => {
  await withServer(
    () => ({}),
    async ({ call, calls }) => {
      assert.match((await call('update_db_config', { client: 'sample' })).error, /не е разрешено.*allowUpdateDb/)
      assert.match((await call('update_db_config', { client: 'example' })).error, /не е разрешено/)
      assert.match((await call('update_db_config', { client: 'гит' })).error, /точно/)
      assert.match((await call('update_db_config', {})).error, /client/)
      assert.equal(calls.length, 0)
    },
  )
})

test('update_db_config: грешка в лога при код 0 е неуспех; отказ предупреждава за състоянието на базата', async () => {
  await withServer(
    (_args, index) => (index === 0 ? { log: 'Грешка при обновяване на конфигурацията на базата данни\r\n' } : { hang: true }),
    async ({ call }) => {
      const failed = await waitFor(call, (await call('update_db_config', { client: 'gitbase' })).jobId)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.errorReason.code, 'unknown_error')

      const second = await call('update_db_config', { client: 'gitbase' })
      await call('cancel_job', { jobId: second.jobId })
      const cancelled = await waitFor(call, second.jobId)
      assert.equal(cancelled.status, 'cancelled')
      assert.match(cancelled.warnings.join(' '), /прекъснато/)
    },
  )
})

test('get_web_url: по клиент или по име на базата; без адрес връща null с бележка', async () => {
  await withServer(
    () => ({}),
    async ({ call, calls }) => {
      const byId = await call('get_web_url', { name: 'gitbase' })
      assert.equal(byId.found, 1)
      assert.equal(byId.matches[0].webUrl, 'http://localhost:8088/GitTest')
      assert.equal(byId.matches[0].matchedBy, 'id')

      const byName = await call('get_web_url', { name: 'гит база' })
      assert.equal(byName.matches[0].webUrl, 'http://localhost:8088/GitTest')

      const byBase = await call('get_web_url', { name: 'git_base' })
      assert.equal(byBase.found, 1)
      assert.equal(byBase.matches[0].id, 'gitbase')
      assert.equal(byBase.matches[0].matchedBy, 'infobase')
      assert.equal(byBase.matches[0].exact, true)

      const serverBase = await call('get_web_url', { name: 'SAMPLE' })
      assert.equal(serverBase.matches[0].id, 'sample')
      assert.equal(serverBase.matches[0].webUrl, null)
      assert.match(serverBase.note, /няма описан адрес/)

      assert.equal((await call('get_web_url', { name: 'несъществуващ' })).found, 0)
      assert.match((await call('get_web_url', {})).error, /name/)
      assert.equal((await call('list_clients')).clients[2].webUrl, 'http://localhost:8088/GitTest')
      assert.equal(calls.length, 0)
    },
  )
})
