import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDumpArgs,
  buildLoadArgs,
  buildUpdateDbArgs,
  buildRepoUpdateArgs,
  clientSecrets,
  formatCommand,
  maskArgs,
  redact,
} from '../src/designer/args.js'
import { SECRET_DB, SECRET_REPO, testClient } from './helpers.js'

const LOG = 'D:\\1C\\onec designer\\logs\\example\\job.log'
const client = testClient('C:\\tmp')

test('dump: файлова база, потребител и парола, пълен експорт', () => {
  const { args } = buildDumpArgs(client, 'D:\\1C\\dumps\\example', LOG, { incremental: false })
  assert.deepEqual(args, [
    'DESIGNER',
    '/F', 'D:\\Bases\\Example Test',
    '/N', 'Админ',
    '/P', SECRET_DB,
    '/DisableStartupMessages', '/DisableStartupDialogs',
    '/DumpConfigToFiles', 'D:\\1C\\dumps\\example',
    '-Format', 'Hierarchical',
    '/Out', LOG,
  ])
})

test('dump: incremental добавя -update -force', () => {
  const { args } = buildDumpArgs(client, 'D:\\dumps\\x', LOG, { incremental: true })
  const i = args.indexOf('-Format')
  assert.deepEqual(args.slice(i, i + 4), ['-Format', 'Hierarchical', '-update', '-force'])
})

test('пътищата с интервали и кирилица остават един аргумент, без кавички', () => {
  const c = testClient('C:\\tmp', { infobase: { file: 'C:\\Users\\Ivan Petrov\\Documents\\База Пример' } })
  const { args } = buildDumpArgs(c, 'D:\\Експорт на клиенти\\example', LOG, { incremental: false })
  assert.equal(args[args.indexOf('/F') + 1], 'C:\\Users\\Ivan Petrov\\Documents\\База Пример')
  assert.equal(args[args.indexOf('/DumpConfigToFiles') + 1], 'D:\\Експорт на клиенти\\example')
  assert.ok(args.every((a) => !a.includes('"')))
})

test('сървърна база: /S "srv\\base"', () => {
  const c = testClient('C:\\tmp', { infobase: { server: '1c-server', ref: 'EXAMPLE' } })
  const { args } = buildDumpArgs(c, 'D:\\d', LOG, { incremental: false })
  assert.equal(args[args.indexOf('/S') + 1], '1c-server\\EXAMPLE')
  assert.ok(!args.includes('/F'))
})

test('вход с Windows акаунт: /WA+ без /N и /P', () => {
  const c = testClient('C:\\tmp', { auth: { os: true } })
  const { args } = buildDumpArgs(c, 'D:\\d', LOG, { incremental: false })
  assert.ok(args.includes('/WA+'))
  assert.ok(!args.includes('/N') && !args.includes('/P'))
})

test('празна парола: /N без /P; без auth: нито едното', () => {
  const noPass = buildDumpArgs(testClient('C:\\tmp', { auth: { user: 'Мария Иванова', password: '' } }), 'D:\\d', LOG, {
    incremental: false,
  }).args
  assert.equal(noPass[noPass.indexOf('/N') + 1], 'Мария Иванова')
  assert.ok(!noPass.includes('/P'))

  const noAuth = buildDumpArgs(testClient('C:\\tmp', { auth: undefined }), 'D:\\d', LOG, { incremental: false }).args
  assert.ok(!noAuth.includes('/N') && !noAuth.includes('/P') && !noAuth.includes('/WA+'))
})

test('repo_update: параметри на хранилището и -force', () => {
  const { args } = buildRepoUpdateArgs(client, LOG)
  const i = args.indexOf('/ConfigurationRepositoryF')
  assert.deepEqual(args.slice(i), [
    '/ConfigurationRepositoryF', 'tcp://repo-server/Example',
    '/ConfigurationRepositoryN', 'RepoUser',
    '/ConfigurationRepositoryP', SECRET_REPO,
    '/ConfigurationRepositoryUpdateCfg',
    '-force',
    '/Out', LOG,
  ])
})

test('repo_update: -v и -revised', () => {
  const { args } = buildRepoUpdateArgs(client, LOG, { version: '57', revised: true })
  const i = args.indexOf('/ConfigurationRepositoryUpdateCfg')
  assert.deepEqual(args.slice(i, i + 5), ['/ConfigurationRepositoryUpdateCfg', '-v', '57', '-revised', '-force'])
})

test('repo_update: версията трябва да е число, а хранилището да е описано', () => {
  assert.throws(() => buildRepoUpdateArgs(client, LOG, { version: '57 /LoadCfg x.cf' }), /цяло число/)
  assert.throws(() => buildRepoUpdateArgs(testClient('C:\\tmp', { repository: undefined }), LOG), /хранилище/)
})

test('експортът и обновяването от хранилището не зареждат и не обновяват базата', () => {
  const all = [
    ...buildDumpArgs(client, 'D:\\d', LOG, { incremental: true }).args,
    ...buildRepoUpdateArgs(client, LOG, { version: '1', revised: true }).args,
  ].map((a) => a.toLowerCase())
  for (const forbidden of ['/loadconfigfromfiles', '/updatedbcfg', '/loadcfg', '/restoreib', '/mergecfg', '/execute']) {
    assert.ok(!all.includes(forbidden), forbidden)
  }
})

test('маскиране: паролите липсват в maskedArgs и в показаната команда', () => {
  const dump = buildDumpArgs(client, 'D:\\d', LOG, { incremental: false })
  const repo = buildRepoUpdateArgs(client, LOG)
  for (const cmd of [dump, repo]) {
    const shown = formatCommand('D:\\Program Files\\1cv8\\8.3.25.1286\\bin\\1cv8.exe', cmd.maskedArgs)
    assert.ok(!shown.includes(SECRET_DB))
    assert.ok(!shown.includes(SECRET_REPO))
    assert.equal(cmd.maskedArgs.length, cmd.args.length)
  }
  assert.equal(dump.maskedArgs[dump.maskedArgs.indexOf('/P') + 1], '***')
  assert.equal(repo.maskedArgs[repo.maskedArgs.indexOf('/ConfigurationRepositoryP') + 1], '***')
  // Потребителите и пътищата не са тайна и остават четими.
  assert.equal(repo.maskedArgs[repo.maskedArgs.indexOf('/ConfigurationRepositoryN') + 1], 'RepoUser')
})

test('maskArgs не зависи от регистъра на ключа', () => {
  assert.deepEqual(maskArgs(['/p', 'x', '/CONFIGURATIONREPOSITORYP', 'y', '/N', 'z']), ['/p', '***', '/CONFIGURATIONREPOSITORYP', '***', '/N', 'z'])
})

test('formatCommand слага кавички само където има интервал', () => {
  assert.equal(formatCommand('C:\\Program Files\\1cv8.exe', ['/F', 'D:\\My Base', '/N', 'Admin']), '"C:\\Program Files\\1cv8.exe" /F "D:\\My Base" /N Admin')
})

test('redact изчиства паролите от произволен текст', () => {
  const secrets = clientSecrets(client)
  assert.deepEqual(secrets, [SECRET_DB, SECRET_REPO])
  const text = redact(`грешка: /P ${SECRET_DB} и ${SECRET_REPO} и пак ${SECRET_DB}`, secrets)
  assert.equal(text, 'грешка: /P *** и *** и пак ***')
})

test('load: /LoadConfigFromFiles с папката и формат Hierarchical, нищо друго', () => {
  const { args, maskedArgs } = buildLoadArgs(client, 'D:\\1C\\dumps\\тест база\\src', LOG)
  assert.deepEqual(args.slice(args.indexOf('/LoadConfigFromFiles')), [
    '/LoadConfigFromFiles',
    'D:\\1C\\dumps\\тест база\\src',
    '-Format',
    'Hierarchical',
    '/Out',
    LOG,
  ])
  assert.ok(args.includes(SECRET_DB))
  assert.ok(!maskedArgs.includes(SECRET_DB))
  const lower = args.map((a) => a.toLowerCase())
  for (const forbidden of ['/updatedbcfg', '/loadcfg', '/restoreib', '/mergecfg', '/execute']) {
    assert.ok(!lower.includes(forbidden), forbidden)
  }
  assert.ok(!lower.some((a) => a.startsWith('/configurationrepository')))
})

test('load със списък: -listFile е между папката и -Format', () => {
  const { args } = buildLoadArgs(client, 'D:\\1C\\dumps\\база\\src', LOG, 'D:\\work\\logs\\x.load-list.txt')
  assert.deepEqual(args.slice(args.indexOf('/LoadConfigFromFiles')), [
    '/LoadConfigFromFiles',
    'D:\\1C\\dumps\\база\\src',
    '-listFile',
    'D:\\work\\logs\\x.load-list.txt',
    '-Format',
    'Hierarchical',
    '/Out',
    LOG,
  ])
})

test('update db: само /UpdateDBCfg след връзката, паролата е маскирана', () => {
  const { args, maskedArgs } = buildUpdateDbArgs(client, LOG)
  assert.deepEqual(args.slice(args.indexOf('/UpdateDBCfg')), ['/UpdateDBCfg', '/Out', LOG])
  assert.ok(args.includes(SECRET_DB))
  assert.ok(!maskedArgs.includes(SECRET_DB))
  const lower = args.map((a) => a.toLowerCase())
  for (const forbidden of ['/loadconfigfromfiles', '/dumpconfigtofiles', '/loadcfg', '/restoreib', '/mergecfg', '/execute']) {
    assert.ok(!lower.includes(forbidden), forbidden)
  }
  assert.ok(!lower.some((a) => a.startsWith('/configurationrepository')))
})
