import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import {
  ConfigError,
  findClients,
  installedPlatformVersions,
  loadConfig,
  normalizeConfig,
  PlatformNotFoundError,
  requireClient,
  resolvePlatformExe,
} from '../src/config.js'
import { cleanup, tempDir, testClient, testConfig, writeTree } from './helpers.js'

const valid = () => ({
  platformDirs: ['D:\\Program Files\\1cv8'],
  workDir: 'D:\\1C\\onec-designer',
  defaultTimeoutMinutes: 45,
  clients: [
    {
      id: 'example',
      name: 'Пример',
      aliases: ['Пример ЕООД'],
      platformVersion: '8.3.25.1286',
      infobase: { file: 'D:\\Bases\\Example' },
      auth: { user: 'Admin', password: 'secret-db' },
      repository: { path: 'tcp://repo/Example', user: 'RepoUser', password: 'secret-repo' },
      dumpDir: 'D:\\1C\\dumps\\example',
    },
  ],
})

test('валидна конфигурация се приема', () => {
  const config = normalizeConfig(valid())
  assert.equal(config.defaultTimeoutMinutes, 45)
  assert.equal(config.clients[0].platformVersion, '8.3.25.1286')
  assert.deepEqual(config.clients[0].auth, { user: 'Admin', password: 'secret-db' })
})

test('незадължителни полета: без auth, без repository, без aliases, таймаут по подразбиране', () => {
  const raw = valid() as Record<string, any>
  delete raw.defaultTimeoutMinutes
  delete raw.clients[0].auth
  delete raw.clients[0].repository
  delete raw.clients[0].aliases
  const config = normalizeConfig(raw)
  assert.equal(config.defaultTimeoutMinutes, 30)
  assert.equal(config.clients[0].auth, undefined)
  assert.equal(config.clients[0].repository, undefined)
  assert.deepEqual(config.clients[0].aliases, [])
})

test('сървърна база и вход с Windows акаунт', () => {
  const raw = valid() as Record<string, any>
  raw.clients[0].infobase = { server: 'srv', ref: 'base' }
  raw.clients[0].auth = { os: true }
  const client = normalizeConfig(raw).clients[0]
  assert.deepEqual(client.infobase, { server: 'srv', ref: 'base' })
  assert.deepEqual(client.auth, { os: true })
})

test('общ platformPath вместо версия по клиент', () => {
  const raw = valid() as Record<string, any>
  delete raw.platformDirs
  delete raw.clients[0].platformVersion
  raw.platformPath = 'C:\\Program Files\\1cv8\\8.3.25.1286\\bin\\1cv8.exe'
  assert.equal(normalizeConfig(raw).platformPath, raw.platformPath)
})

test('грешки в конфигурацията се отказват с ясно съобщение', () => {
  const broken: [string, (raw: Record<string, any>) => void, RegExp][] = [
    ['без платформа', (r) => delete r.platformDirs, /platformDirs/],
    ['относителен workDir', (r) => (r.workDir = 'work'), /абсолютен път/],
    ['невалиден таймаут', (r) => (r.defaultTimeoutMinutes = -1), /defaultTimeoutMinutes/],
    ['id с главни букви', (r) => (r.clients[0].id = 'Example'), /малки латински/],
    ['id с път', (r) => (r.clients[0].id = '..\\x'), /малки латински/],
    ['версия в грешен вид', (r) => (r.clients[0].platformVersion = '8.3'), /8\.3\.25\.1286/],
    ['без версия и без platformPath', (r) => delete r.clients[0].platformVersion, /platformVersion/],
    ['без база', (r) => delete r.clients[0].infobase, /infobase/],
    ['относителен dumpDir', (r) => (r.clients[0].dumpDir = 'dumps\\x'), /абсолютен път/],
    ['невалиден auth', (r) => (r.clients[0].auth = { os: 'yes' }), /auth/],
    ['хранилище без потребител', (r) => delete r.clients[0].repository.user, /user/],
    ['повтарящо се id', (r) => r.clients.push({ ...r.clients[0] }), /Повтарящо се id/],
  ]
  for (const [name, mutate, pattern] of broken) {
    const raw = valid()
    mutate(raw)
    assert.throws(() => normalizeConfig(raw), (err: unknown) => err instanceof ConfigError && pattern.test(err.message), name)
  }
})

test('съобщенията за грешка не съдържат пароли', () => {
  const raw = valid() as Record<string, any>
  raw.clients[0].repository.password = 12345
  raw.clients[0].auth.password = 'secret-db'
  try {
    normalizeConfig(raw)
    assert.fail('трябваше да хвърли')
  } catch (err) {
    assert.ok(!(err as Error).message.includes('secret-db'))
    assert.ok(!(err as Error).message.includes('12345'))
  }
})

test('loadConfig чете файла от ONEC_DESIGNER_CONFIG; повреден JSON не изтича в грешката', () => {
  const dir = tempDir()
  const saved = process.env.ONEC_DESIGNER_CONFIG
  try {
    const path = join(dir, 'моят config.json')
    process.env.ONEC_DESIGNER_CONFIG = path
    assert.throws(() => loadConfig(), /Не е намерен конфигурационният файл/)

    writeFileSync(path, '\uFEFF' + JSON.stringify(valid()))
    assert.equal(loadConfig().clients[0].id, 'example')

    writeFileSync(path, '{ "clients": [ { "auth": { "password": "secret-db" ')
    assert.throws(() => loadConfig(), (err: unknown) => err instanceof ConfigError && !err.message.includes('secret-db'))
  } finally {
    if (saved === undefined) delete process.env.ONEC_DESIGNER_CONFIG
    else process.env.ONEC_DESIGNER_CONFIG = saved
    cleanup(dir)
  }
})

test('1cv8.exe се намира по версията на клиента във всяка от platformDirs', () => {
  const dir = tempDir()
  try {
    const config = testConfig(dir)
    const second = join(dir, 'platform x86')
    writeTree(second, { '8.3.16.1224/bin/1cv8.exe': '', 'common/readme.txt': '' })
    config.platformDirs.push(second)

    assert.deepEqual(installedPlatformVersions(config), ['8.3.16.1224', '8.3.25.1286'])
    assert.equal(resolvePlatformExe(config, config.clients[0]), join(dir, 'platform', '8.3.25.1286', 'bin', '1cv8.exe'))
    assert.equal(
      resolvePlatformExe(config, testClient(dir, { platformVersion: '8.3.16.1224' })),
      join(second, '8.3.16.1224', 'bin', '1cv8.exe'),
    )
  } finally {
    cleanup(dir)
  }
})

test('липсваща версия: ясна грешка с инсталираните версии', () => {
  const dir = tempDir()
  try {
    const config = testConfig(dir)
    assert.throws(
      () => resolvePlatformExe(config, testClient(dir, { platformVersion: '8.3.99.1' })),
      (err: unknown) => err instanceof PlatformNotFoundError && /8\.3\.99\.1/.test(err.message) && /8\.3\.25\.1286/.test(err.message),
    )
  } finally {
    cleanup(dir)
  }
})

test('find_client: по id, име и alias, без значение от регистъра', () => {
  const dir = tempDir()
  try {
    const config = testConfig(dir, [
      testClient(dir),
      testClient(dir, { id: 'example-test', name: 'Пример тест', aliases: [] }),
      testClient(dir, { id: 'sample', name: 'Образец', aliases: ['Sample Ltd', 'ОБРАЗЕЦ ООД'] }),
    ])
    assert.equal(findClients(config, 'ПРИМЕР еоод')[0].client.id, 'example')
    assert.equal(findClients(config, 'ПРИМЕР еоод')[0].matchedBy, 'alias')
    assert.equal(findClients(config, '  образец  ооd'.replace('ооd', 'ооД'))[0].client.id, 'sample')
    assert.equal(findClients(config, 'SAMPLE')[0].matchedBy, 'id')
    // Точното съвпадение печели пред частичните.
    assert.deepEqual(findClients(config, 'пример').map((m) => m.client.id), ['example'])
    // Частично: и двата клиента съдържат „прим“.
    assert.deepEqual(findClients(config, 'прим').map((m) => m.client.id), ['example', 'example-test'])
    assert.deepEqual(findClients(config, 'няма такъв'), [])

    assert.equal(requireClient(config, 'Образец').id, 'sample')
    assert.throws(() => requireClient(config, 'прим'), /няколко клиента/)
    assert.throws(() => requireClient(config, 'няма такъв'), /Няма клиент/)
    assert.throws(() => requireClient(config, undefined), /задължителен/)
  } finally {
    cleanup(dir)
  }
})

test('allowLoad: по подразбиране липсва; true се запазва; false не се записва', () => {
  assert.equal(normalizeConfig(valid()).clients[0].allowLoad, undefined)
  const on = valid()
  ;(on.clients[0] as any).allowLoad = true
  assert.equal(normalizeConfig(on).clients[0].allowLoad, true)
  const off = valid()
  ;(off.clients[0] as any).allowLoad = false
  assert.equal(normalizeConfig(off).clients[0].allowLoad, undefined)
})

test('allowLoad: друго освен true/false е грешка', () => {
  const bad = valid()
  ;(bad.clients[0] as any).allowLoad = 'да'
  assert.throws(
    () => normalizeConfig(bad),
    (e: unknown) => e instanceof ConfigError && /"allowLoad" трябва да е true или false/.test(e.message),
  )
})

test('allowUpdateDb: по подразбиране липсва; true се запазва; друго освен true/false е грешка', () => {
  assert.equal(normalizeConfig(valid()).clients[0].allowUpdateDb, undefined)
  const on = valid()
  ;(on.clients[0] as any).allowUpdateDb = true
  assert.equal(normalizeConfig(on).clients[0].allowUpdateDb, true)
  const off = valid()
  ;(off.clients[0] as any).allowUpdateDb = false
  assert.equal(normalizeConfig(off).clients[0].allowUpdateDb, undefined)
  const bad = valid()
  ;(bad.clients[0] as any).allowUpdateDb = 1
  assert.throws(
    () => normalizeConfig(bad),
    (e: unknown) => e instanceof ConfigError && /"allowUpdateDb" трябва да е true или false/.test(e.message),
  )
})

test('webUrl: по избор; празно се пропуска; приема само http/https', () => {
  assert.equal(normalizeConfig(valid()).clients[0].webUrl, undefined)
  const on = valid()
  ;(on.clients[0] as any).webUrl = ' http://localhost:8088/Base '
  assert.equal(normalizeConfig(on).clients[0].webUrl, 'http://localhost:8088/Base')
  const empty = valid()
  ;(empty.clients[0] as any).webUrl = ''
  assert.equal(normalizeConfig(empty).clients[0].webUrl, undefined)
  for (const value of ['localhost:8088/Base', 'file:///C:/x', 5]) {
    const bad = valid()
    ;(bad.clients[0] as any).webUrl = value
    assert.throws(
      () => normalizeConfig(bad),
      (e: unknown) => e instanceof ConfigError && /"webUrl" трябва да е адрес/.test(e.message),
    )
  }
})
