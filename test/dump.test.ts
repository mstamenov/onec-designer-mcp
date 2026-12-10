import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContainerError, extractFormModule, unpackContainer } from '../src/dump/container.js'
import { extractFormModules } from '../src/dump/form-modules.js'
import { parseConfigurationObjects, resolveType } from '../src/dump/objects.js'
import { readDumpObject } from '../src/dump/read.js'
import { PathError, resolveInside } from '../src/dump/safe-path.js'
import { globToRegExp, searchDump } from '../src/dump/search.js'
import { cleanup, CONFIGURATION_XML, formBin, packContainer, tempDir, writeTree } from './helpers.js'

const MODULE = 'Процедура ПриОткрытии()\r\n\tСъобщи("Здравей");\r\nКрайПроцедура\r\n'
const BOM = '\uFEFF'

// ---------- контейнер (Form.bin) ----------

test('контейнер: частите form и module се четат по име', () => {
  const files = unpackContainer(formBin(MODULE))
  assert.deepEqual([...files.keys()], ['form', 'module'])
  assert.equal(files.get('module')!.toString('utf-8'), BOM + MODULE)
})

test('контейнер: данни, разделени на няколко свързани блока', () => {
  const long = MODULE.repeat(200)
  const module = extractFormModule(formBin(long, { splitBodies: true }))
  assert.equal(module!.toString('utf-8'), BOM + long)
})

test('модул: връща се с BOM, както платформата записва .bsl; празен модул е null', () => {
  assert.equal(extractFormModule(formBin(MODULE))!.toString('utf-8'), BOM + MODULE)
  assert.equal(extractFormModule(formBin('')), null)
  assert.equal(extractFormModule(formBin('\r\n\r\n  ')), null)
  // Без BOM в контейнера: добавя се.
  const noBom = packContainer({ form: Buffer.from('{}'), module: Buffer.from(MODULE, 'utf-8') })
  assert.equal(extractFormModule(noBom)!.toString('utf-8'), BOM + MODULE)
})

test('повреден или чужд файл се отказва с ContainerError, без да зацикля', () => {
  assert.throws(() => unpackContainer(Buffer.from('това не е контейнер')), ContainerError)
  assert.throws(() => unpackContainer(Buffer.alloc(4096)), ContainerError)
  const good = formBin(MODULE)
  assert.throws(() => unpackContainer(good.subarray(0, good.length - 40)), ContainerError)
  assert.throws(() => extractFormModule(packContainer({ form: Buffer.from('{}') })), /module/)
  assert.throws(() => extractFormModule(packContainer({ module: Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x90]) })), ContainerError)

  // Блок, който сочи сам към себе си.
  const loop = Buffer.concat([Buffer.alloc(16), Buffer.from('\r\n00000100 00000004 00000010 \r\n', 'latin1'), Buffer.alloc(8)])
  assert.throws(() => unpackContainer(loop), ContainerError)
})

// ---------- извличане на модулите след експорт ----------

function dumpWithForms(root: string): void {
  writeTree(root, {
    'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.bin': formBin(MODULE),
    'Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form.bin': formBin(''),
    'Documents/Фактура/Forms/Управлявана/Ext/Form.xml': '<Form/>',
    'Documents/Фактура/Forms/Управлявана/Ext/Form/Module.bsl': BOM + 'Процедура Управлявана()\r\nКрайПроцедура\r\n',
    'CommonForms/Повредена/Ext/Form.bin': 'не е контейнер',
  })
}

test('модулите на обикновените форми се записват в Ext\\Form\\Module.bsl', async () => {
  const root = tempDir()
  try {
    dumpWithForms(root)
    const result = await extractFormModules(root, { onlyChanged: false })
    assert.deepEqual(
      { total: result.total, extracted: result.extracted, empty: result.empty, failed: result.failed.length },
      { total: 3, extracted: 1, empty: 1, failed: 1 },
    )
    assert.equal(result.failed[0].path, 'CommonForms/Повредена/Ext/Form.bin')

    const target = join(root, 'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl')
    assert.equal(readFileSync(target, 'utf-8'), BOM + MODULE)
    // Форма без код не получава файл; управляваната не се пипа.
    assert.ok(!existsSync(join(root, 'Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form')))
    assert.match(readFileSync(join(root, 'Documents/Фактура/Forms/Управлявана/Ext/Form/Module.bsl'), 'utf-8'), /Управлявана/)
  } finally {
    cleanup(root)
  }
})

test('incremental: обработват се само Form.bin, по-нови от своя Module.bsl', async () => {
  const root = tempDir()
  try {
    dumpWithForms(root)
    await extractFormModules(root, { onlyChanged: false })
    const source = join(root, 'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.bin')
    const target = join(root, 'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl')

    const second = await extractFormModules(root, { onlyChanged: true })
    assert.equal(second.upToDate, 1)
    assert.equal(second.extracted, 0)

    // Формата е променена и експортирана наново.
    writeFileSync(source, formBin('Процедура Нова()\r\nКрайПроцедура\r\n'))
    const future = new Date(Date.now() + 60_000)
    utimesSync(source, future, future)
    const third = await extractFormModules(root, { onlyChanged: true })
    assert.equal(third.extracted, 1)
    assert.match(readFileSync(target, 'utf-8'), /Процедура Нова/)
  } finally {
    cleanup(root)
  }
})

test('остатъци се махат: изтрита форма и форма, останала без код', async () => {
  const root = tempDir()
  try {
    dumpWithForms(root)
    // Наш Module.bsl от форма, която платформата вече е изтрила от експорта.
    writeTree(root, { 'Catalogs/Стар/Forms/Изтрита/Ext/Form/Module.bsl': BOM + 'Процедура Стара()' })
    await extractFormModules(root, { onlyChanged: false })
    assert.ok(!existsSync(join(root, 'Catalogs/Стар/Forms/Изтрита/Ext/Form/Module.bsl')))

    // Кодът на формата е изтрит: старият Module.bsl не бива да остава.
    const ext = join(root, 'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext')
    writeFileSync(join(ext, 'Form.bin'), formBin(''))
    const result = await extractFormModules(root, { onlyChanged: false })
    assert.equal(result.removed, 1)
    assert.ok(!existsSync(join(ext, 'Form', 'Module.bsl')))
  } finally {
    cleanup(root)
  }
})

// ---------- проверка на пътищата ----------

test('пътищата остават вътре в папката на експорта', () => {
  const base = tempDir()
  try {
    const root = join(base, 'dump')
    writeTree(root, { 'Catalogs/Контрагенти/Ext/ObjectModule.bsl': 'код' })
    writeTree(base, { 'secret.txt': 'тайна', 'dump-other/x.txt': 'x' })

    const ok = resolveInside(root, 'Catalogs/Контрагенти/Ext/ObjectModule.bsl')
    assert.equal(readFileSync(ok, 'utf-8'), 'код')
    assert.equal(resolveInside(root, 'Catalogs\\Контрагенти\\Ext\\ObjectModule.bsl'), ok)
    assert.equal(resolveInside(root, './Catalogs/./Контрагенти/Ext/ObjectModule.bsl'), ok)

    const rejected = [
      '../secret.txt',
      '..\\secret.txt',
      'Catalogs/../../secret.txt',
      'Catalogs\\..\\..\\secret.txt',
      '../dump-other/x.txt',
      join(base, 'secret.txt'),
      'C:\\Windows\\win.ini',
      'C:Windows\\win.ini',
      '/etc/passwd',
      '\\Windows\\win.ini',
      '\\\\server\\share\\file.txt',
      '~/secret.txt',
      'Catalogs/\0/x',
    ]
    for (const path of rejected) assert.throws(() => resolveInside(root, path), PathError, path)

    assert.throws(() => resolveInside(root, 'Catalogs/Няма.bsl'), /Няма такъв файл/)
    assert.throws(() => resolveInside(join(base, 'no-dump'), 'x'), /dump_config/)
  } finally {
    cleanup(base)
  }
})

test('symlink и junction, които водят извън експорта, се отказват', () => {
  const base = tempDir()
  try {
    const root = join(base, 'dump')
    const outside = join(base, 'outside')
    writeTree(root, { 'Catalogs/a.bsl': 'вътре' })
    writeTree(outside, { 'secret.txt': 'тайна' })

    // Junction не иска администраторски права под Windows; на другите системи е обикновен symlink.
    symlinkSync(outside, join(root, 'link-out'), 'junction')
    assert.throws(() => resolveInside(root, 'link-out/secret.txt'), PathError)
    assert.throws(() => resolveInside(root, 'link-out'), PathError)

    // Връзка, която остава вътре, е позволена.
    symlinkSync(join(root, 'Catalogs'), join(root, 'link-in'), 'junction')
    assert.equal(readFileSync(resolveInside(root, 'link-in/a.bsl'), 'utf-8'), 'вътре')
  } finally {
    cleanup(base)
  }
})

// ---------- търсене ----------

function searchableDump(root: string): void {
  writeTree(root, {
    'Catalogs/Контрагенти/Ext/ObjectModule.bsl':
      BOM + ['// Модул на обект', 'Процедура ПередЗаписью(Отказ)', '\tПроверитьЕИК();', 'КонецПроцедуры', '', 'Функция ПроверитьЕИК()', '\tВозврат Истина;', 'КонецФункции'].join('\r\n'),
    'Catalogs/Контрагенти.xml': '<Catalog><Name>Контрагенти</Name><Attribute>ЕИК</Attribute></Catalog>',
    'Documents/Фактура/Forms/Форма/Ext/Form.bin': formBin('Процедура ПроверитьЕИК()\r\nКрайПроцедура'),
    'Documents/Фактура/Ext/ObjectModule.bsl': BOM + 'Процедура ОбработкаПроведения()\r\nКонецПроцедуры',
    'CommonPictures/Лого/Ext/Picture.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]),
  })
}

test('търсене: файл, ред и контекст ±2 реда, без значение от регистъра', async () => {
  const root = tempDir()
  try {
    searchableDump(root)
    const result = await searchDump(root, { pattern: 'функция проверитьеик' })
    assert.equal(result.matches.length, 1)
    assert.deepEqual(result.matches[0], {
      file: 'Catalogs/Контрагенти/Ext/ObjectModule.bsl',
      line: 6,
      text: 'Функция ПроверитьЕИК()',
      before: ['КонецПроцедуры', ''],
      after: ['\tВозврат Истина;', 'КонецФункции'],
    })
  } finally {
    cleanup(root)
  }
})

test('търсене: литерал, regex, glob и ограничение на броя', async () => {
  const root = tempDir()
  try {
    searchableDump(root)
    // Литералът не се тълкува като регулярен израз.
    assert.equal((await searchDump(root, { pattern: 'ПроверитьЕИК()' })).matches.length, 2)
    assert.equal((await searchDump(root, { pattern: '^(Процедура|Функция)\\s+\\S+', regex: true })).matches.length, 3)
    await assert.rejects(searchDump(root, { pattern: '(', regex: true }), /Невалиден регулярен израз/)

    const onlyXml = await searchDump(root, { pattern: 'ЕИК', glob: '*.xml' })
    assert.deepEqual(onlyXml.matches.map((m) => m.file), ['Catalogs/Контрагенти.xml'])
    const onlyDocs = await searchDump(root, { pattern: 'Процедура', glob: 'Documents/**' })
    assert.deepEqual(onlyDocs.matches.map((m) => m.file), ['Documents/Фактура/Ext/ObjectModule.bsl'])

    const limited = await searchDump(root, { pattern: 'ЕИК', maxResults: 1 })
    assert.equal(limited.matches.length, 1)
    assert.equal(limited.truncated, true)
  } finally {
    cleanup(root)
  }
})

test('търсене: намира кода на обикновена форма едва след извличането на модула', async () => {
  const root = tempDir()
  try {
    searchableDump(root)
    const inForms = { pattern: 'ПроверитьЕИК', glob: 'Documents/**' }
    assert.equal((await searchDump(root, inForms)).matches.length, 0)

    await extractFormModules(root, { onlyChanged: false })
    const after = await searchDump(root, inForms)
    assert.deepEqual(after.matches.map((m) => m.file), ['Documents/Фактура/Forms/Форма/Ext/Form/Module.bsl'])
  } finally {
    cleanup(root)
  }
})

test('търсене: не следва връзки навън и спира по време', async () => {
  const base = tempDir()
  try {
    const root = join(base, 'dump')
    searchableDump(root)
    writeTree(join(base, 'outside'), { 'secret.bsl': 'Процедура Тайна()' })
    symlinkSync(join(base, 'outside'), join(root, 'link-out'), 'junction')
    assert.equal((await searchDump(root, { pattern: 'Тайна' })).matches.length, 0)

    const timed = await searchDump(root, { pattern: 'Процедура', timeLimitMs: -1 })
    assert.equal(timed.timedOut, true)
  } finally {
    cleanup(base)
  }
})

test('glob → RegExp', () => {
  const match = (glob: string, path: string) => {
    const { regex, basenameOnly } = globToRegExp(glob)
    return regex.test(basenameOnly ? path.split('/').pop()! : path)
  }
  assert.ok(match('*.bsl', 'Catalogs/X/Ext/ObjectModule.bsl'))
  assert.ok(!match('*.bsl', 'Catalogs/X.xml'))
  assert.ok(match('**/ObjectModule.bsl', 'Catalogs/X/Ext/ObjectModule.bsl'))
  assert.ok(match('Catalogs/**/*.bsl', 'Catalogs/X/Ext/ObjectModule.bsl'))
  assert.ok(!match('Catalogs/*.bsl', 'Catalogs/X/Ext/ObjectModule.bsl'))
  assert.ok(match('*.{bsl,xml}', 'a/b.XML'))
  assert.ok(match('Catalogs\\Контрагенти\\**', 'Catalogs/Контрагенти/Ext/ObjectModule.bsl'))
  assert.throws(() => globToRegExp('*.{bsl'), /Невалиден glob/)
})

// ---------- четене ----------

test('четене: текст на части, с totalLines и nextOffset', async () => {
  const root = tempDir()
  try {
    const lines = Array.from({ length: 1200 }, (_, i) => `// ред ${i + 1}`)
    writeTree(root, { 'CommonModules/Голям/Ext/Module.bsl': BOM + lines.join('\r\n') + '\r\n' })

    const first = await readDumpObject(root, { path: 'CommonModules/Голям/Ext/Module.bsl' })
    assert.equal(first.totalLines, 1200)
    assert.equal(first.returnedLines, 500)
    assert.equal(first.hasMore, true)
    assert.equal(first.nextOffset, 501)
    assert.ok((first.content as string).startsWith('// ред 1\n// ред 2'))

    const last = await readDumpObject(root, { path: 'CommonModules/Голям/Ext/Module.bsl', offset: 1101, limit: 500 })
    assert.equal(last.returnedLines, 100)
    assert.equal(last.hasMore, false)
    assert.equal(last.nextOffset, undefined)
    assert.ok((last.content as string).endsWith('// ред 1200'))

    const capped = await readDumpObject(root, { path: 'CommonModules/Голям/Ext/Module.bsl', limit: 100000 })
    assert.equal(capped.returnedLines, 1200)
  } finally {
    cleanup(root)
  }
})

test('четене: за .bin само размерът; за Form.bin и пътят до извлечения модул', async () => {
  const root = tempDir()
  try {
    writeTree(root, {
      'Catalogs/К/Forms/Форма/Ext/Form.bin': formBin(MODULE),
      'Catalogs/К/Forms/Празна/Ext/Form.bin': formBin(''),
      'CommonTemplates/Макет/Ext/Template.bin': Buffer.from([1, 2, 3, 0, 5]),
      'Странен.txt': Buffer.from([0x41, 0x00, 0x42]),
    })
    await extractFormModules(root, { onlyChanged: false })

    const form = await readDumpObject(root, { path: 'Catalogs/К/Forms/Форма/Ext/Form.bin' })
    assert.equal(form.binary, true)
    assert.equal(form.content, undefined)
    assert.equal(form.modulePath, 'Catalogs/К/Forms/Форма/Ext/Form/Module.bsl')
    assert.ok((form.sizeBytes as number) > 0)

    const empty = await readDumpObject(root, { path: 'Catalogs/К/Forms/Празна/Ext/Form.bin' })
    assert.equal(empty.modulePath, undefined)

    const template = await readDumpObject(root, { path: 'CommonTemplates/Макет/Ext/Template.bin' })
    assert.deepEqual(template, { path: 'CommonTemplates/Макет/Ext/Template.bin', type: 'binary', binary: true, sizeBytes: 5 })

    // Бинарно съдържание с текстово разширение също не се връща.
    assert.equal((await readDumpObject(root, { path: 'Странен.txt' })).binary, true)
  } finally {
    cleanup(root)
  }
})

test('четене: папка се изброява; път навън се отказва', async () => {
  const base = tempDir()
  try {
    const root = join(base, 'dump')
    writeTree(root, { 'Catalogs/А.xml': '<a/>', 'Catalogs/А/Ext/ObjectModule.bsl': 'x' })
    writeTree(base, { 'secret.txt': 'тайна' })
    mkdirSync(join(root, 'Documents'))

    const dir = await readDumpObject(root, { path: 'Catalogs' })
    assert.equal(dir.type, 'directory')
    assert.deepEqual(dir.entries, ['А/', 'А.xml'])
    assert.equal((await readDumpObject(root, { path: '' })).type, 'directory')

    await assert.rejects(readDumpObject(root, { path: '../secret.txt' }), PathError)
    await assert.rejects(readDumpObject(root, { path: join(base, 'secret.txt') }), PathError)
  } finally {
    cleanup(base)
  }
})

// ---------- обекти от Configuration.xml ----------

test('list_objects: обектите по вид, с папката им в експорта', () => {
  const parsed = parseConfigurationObjects(CONFIGURATION_XML)
  assert.equal(parsed.name, 'ТестоваКонфигурация')
  const byType = Object.fromEntries(parsed.groups.map((g) => [g.type, g]))
  assert.deepEqual(byType.Catalog, { type: 'Catalog', dir: 'Catalogs', count: 3, names: ['Контрагенти', 'Номенклатура', 'Валути'] })
  // Единичен обект също е масив.
  assert.deepEqual(byType.Document.names, ['Фактура'])
  assert.equal(byType.InformationRegister.dir, 'InformationRegisters')
  assert.throws(() => parseConfigurationObjects('<Other/>'), /очакваната структура/)
})

test('list_objects: типът се разпознава на английски, български и руски', () => {
  const known = ['Catalog', 'Document', 'InformationRegister', 'CommonModule']
  assert.equal(resolveType('Catalog', known), 'Catalog')
  assert.equal(resolveType('catalogs', known), 'Catalog')
  assert.equal(resolveType('Справочници', known), 'Catalog')
  assert.equal(resolveType('справочники', known), 'Catalog')
  assert.equal(resolveType('Документи', known), 'Document')
  assert.equal(resolveType('Регистри за сведения', known), 'InformationRegister')
  assert.equal(resolveType('общи модули', known), 'CommonModule')
  assert.equal(resolveType('Отчети', known), null)
})
