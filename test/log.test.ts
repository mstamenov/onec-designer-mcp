import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyLog, judgeStep, logWarnings } from '../src/designer/errors.js'
import { decodeLog, tailLines } from '../src/designer/log.js'

const TEXT = 'Потребителя на ИБ не е идентифициран\r\n'

/** Кодира кирилица в windows-1251 (А-я са 0xC0-0xFF). */
function cp1251(text: string): Buffer {
  return Buffer.from(
    [...text].map((ch) => {
      const code = ch.charCodeAt(0)
      if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0
      return code
    }),
  )
}

test('лог в UTF-8 с BOM (както пише 8.3.25)', () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(TEXT, 'utf-8')])
  assert.deepEqual(decodeLog(bytes), { text: TEXT, encoding: 'utf-8-bom' })
})

test('лог в UTF-16 LE и BE с BOM', () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TEXT, 'utf16le')])
  assert.deepEqual(decodeLog(le), { text: TEXT, encoding: 'utf-16le' })

  const be = Buffer.from(TEXT, 'utf16le').swap16()
  assert.deepEqual(decodeLog(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), { text: TEXT, encoding: 'utf-16be' })
})

test('лог без BOM: валиден UTF-8 се чете като UTF-8', () => {
  assert.deepEqual(decodeLog(Buffer.from(TEXT, 'utf-8')), { text: TEXT, encoding: 'utf-8' })
})

test('лог без BOM, невалиден UTF-8: windows-1251', () => {
  assert.deepEqual(decodeLog(cp1251(TEXT)), { text: TEXT, encoding: 'windows-1251' })
})

test('празен лог', () => {
  assert.equal(decodeLog(new Uint8Array()).text, '')
})

test('tailLines връща последните редове без празните накрая', () => {
  const text = Array.from({ length: 80 }, (_, i) => `ред ${i + 1}`).join('\r\n') + '\r\n\r\n'
  const tail = tailLines(text, 50)
  assert.equal(tail.length, 50)
  assert.equal(tail[0], 'ред 31')
  assert.equal(tail[49], 'ред 80')
})

// Логове, взети от реални стартирания на 1cv8.exe 8.3.25.1286 с български интерфейс.
const REAL = {
  auth: 'Потребителя на ИБ не е идентифициран\r\n',
  notFound: 'Информационната база не е намерена!\r\n',
  locked:
    'Грешка при заключването на информационната база за конфигуриране.\r\nВъзможно е информационната база вече да е отворена от Конфигуратора.\r\n',
  notBound: 'Връзка с хранилището на конфиуграцията не е зададена\r\n',
}

test('реални логове: грешен потребител или парола', () => {
  assert.equal(classifyLog(REAL.auth, 'dump_config')?.code, 'auth_failed')
  assert.equal(judgeStep(1, REAL.auth, 'repo_update')?.code, 'auth_failed')
})

test('реални логове: базата не е намерена', () => {
  assert.equal(judgeStep(1, REAL.notFound, 'dump_config')?.code, 'infobase_not_found')
})

test('реални логове: базата е отворена в Конфигуратора', () => {
  assert.equal(judgeStep(1, REAL.locked, 'dump_config')?.code, 'infobase_locked')
})

test('„не е свързана с хранилище“ е грешка при обновяване, но само предупреждение при експорт', () => {
  // При repo_update това е причината за неуспех, дори кодът да е 0.
  assert.equal(judgeStep(0, REAL.notBound, 'repo_update')?.code, 'repository_not_bound')
  // При експорт същият ред излиза и при успех.
  assert.equal(judgeStep(0, REAL.notBound, 'dump_config'), null)
  assert.deepEqual(logWarnings(REAL.notBound, 'dump_config'), ['Връзка с хранилището на конфиуграцията не е зададена'])
  assert.deepEqual(logWarnings(REAL.notBound, 'repo_update'), [])
})

test('руски текстове на същите грешки', () => {
  assert.equal(classifyLog('Пользователь ИБ не идентифицирован', 'dump_config')?.code, 'auth_failed')
  assert.equal(classifyLog('Информационная база не обнаружена', 'dump_config')?.code, 'infobase_not_found')
  assert.equal(
    classifyLog('Ошибка блокировки информационной базы для конфигурирования.', 'dump_config')?.code,
    'infobase_locked',
  )
  assert.equal(classifyLog('Информационная база не подключена к хранилищу', 'repo_update')?.code, 'repository_not_bound')
})

test('хранилище: грешен вход и захванати обекти', () => {
  assert.equal(
    classifyLog('Ошибка аутентификации в хранилище конфигурации', 'repo_update')?.code,
    'repository_auth_failed',
  )
  assert.equal(
    classifyLog('Грешка при удостоверяване в хранилището: грешна парола', 'repo_update')?.code,
    'repository_auth_failed',
  )
  assert.equal(classifyLog('Объект захвачен в хранилище другим пользователем', 'repo_update')?.code, 'objects_locked')
  assert.equal(classifyLog('Има захванати обекти', 'repo_update')?.code, 'objects_locked')
})

test('exit code 0 не е достатъчен: грешка в лога проваля стъпката', () => {
  assert.equal(judgeStep(0, REAL.locked, 'dump_config')?.code, 'infobase_locked')
  assert.equal(judgeStep(0, 'Ошибка: что-то пошло не так', 'repo_update')?.code, 'unknown_error')
})

test('успех: код 0 и чист лог', () => {
  assert.equal(judgeStep(0, '', 'dump_config'), null)
  assert.equal(judgeStep(0, 'Обновление конфигурации успешно завершено', 'repo_update'), null)
})

test('неразпозната грешка: код и последните редове от лога', () => {
  const reason = judgeStep(1, 'ред 1\r\nнещо непознато се случи\r\n', 'dump_config')
  assert.equal(reason?.code, 'unknown_error')
  assert.match(reason!.message, /код 1/)
  assert.match(reason!.message, /нещо непознато се случи/)
  assert.match(judgeStep(1, '', 'dump_config')!.message, /празен лог/)
})

test('load_config: ред „Грешка“ при код 0 е неуспех; чист лог е успех', () => {
  assert.equal(judgeStep(0, 'Зареждането завърши\r\n', 'load_config'), null)
  const reason = judgeStep(0, 'Грешка при зареждане на файл Catalogs/X.xml\r\n', 'load_config')
  assert.equal(reason?.code, 'unknown_error')
  assert.match(reason!.message, /Catalogs\/X\.xml/)
  // Експортът се проверява по Configuration.xml, не по такъв ред.
  assert.equal(judgeStep(0, 'Грешка в нещо\r\n', 'dump_config'), null)
})

test('load_config: база, вързана към хранилище, е неуспех и при код 0; при експорт остава предупреждение', () => {
  const line = 'Връзка с хранилището на конфигурацията не е зададена'
  const reason = judgeStep(0, `${line}\r\n`, 'load_config')
  assert.equal(reason?.code, 'repository_bound')
  assert.match(reason!.message, /вързана към хранилище/)
  assert.equal(judgeStep(0, `${line}\r\n`, 'dump_config'), null)
  assert.deepEqual(logWarnings(`${line}\r\n`, 'dump_config'), [line])
  assert.equal(judgeStep(0, `${line}\r\n`, 'repo_update')?.code, 'repository_not_bound')
})
