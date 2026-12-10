import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { buildLoadList, formOf } from '../src/dump/load-list.js'
import { PathError } from '../src/dump/safe-path.js'
import { cleanup, dumpFiles, formBin, tempDir, writeTree } from './helpers.js'

const TREE = dumpFiles({
  '.onec-designer.json': '{}',
  'Catalogs/Контрагенти.xml': '<x/>',
  'Catalogs/Контрагенти/Ext/ObjectModule.bsl': 'а',
  'Catalogs/Контрагенти/Forms/ФормаЕлемент.xml': '<x/>',
  'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.xml': '<x/>',
  'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl': 'а',
  'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Items/Картинка/Picture.png': 'а',
  'Catalogs/Контрагенти/Forms/ФормаСписък.xml': '<x/>',
  'Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form.bin': formBin('а'),
  'Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form/Module.bsl': 'а',
  'Catalogs/Валути.xml': '<x/>',
  'CommonForms/Избор.xml': '<x/>',
  'CommonForms/Избор/Ext/Form.xml': '<x/>',
  'CommonForms/Избор/Ext/Form/Module.bsl': 'а',
  'CommonModules/Общи.xml': '<x/>',
  'CommonModules/Общи/Ext/Module.bsl': 'а',
})

function withDump(run: (root: string) => void): void {
  const root = tempDir()
  try {
    writeTree(root, TREE)
    run(root)
  } finally {
    cleanup(root)
  }
}

test('formOf: форма на обект, обща форма, вложен собственик и обект с име Forms', () => {
  assert.deepEqual(formOf('Catalogs/К/Forms/Ф/Ext/Form/Module.bsl'), {
    ownerXml: 'Catalogs/К.xml',
    formXml: 'Catalogs/К/Forms/Ф.xml',
    formDir: 'Catalogs/К/Forms/Ф',
  })
  assert.equal(formOf('Catalogs/К/Forms/Ф.xml')?.formDir, 'Catalogs/К/Forms/Ф')
  assert.deepEqual(formOf('CommonForms/О/Ext/Form.xml'), {
    ownerXml: 'CommonForms/О.xml',
    formXml: 'CommonForms/О.xml',
    formDir: 'CommonForms/О',
  })
  assert.equal(formOf('CommonForms/О.xml')?.formDir, 'CommonForms/О')
  assert.equal(formOf('ExternalDataSources/И/Tables/Т/Forms/Ф/Ext/Form.xml')?.ownerXml, 'ExternalDataSources/И/Tables/Т.xml')
  assert.equal(formOf('Catalogs/Forms/Ext/ObjectModule.bsl'), null)
  assert.equal(formOf('Catalogs/Forms.xml'), null)
  assert.equal(formOf('Catalogs/К/Ext/ObjectModule.bsl'), null)
})

test('списък: файл извън форма влиза сам', () => {
  withDump((root) => {
    const list = buildLoadList(root, ['CommonModules\\Общи\\Ext\\Module.bsl', 'Catalogs/Валути.xml'])
    assert.deepEqual(list.files, ['CommonModules/Общи/Ext/Module.bsl', 'Catalogs/Валути.xml'])
    assert.deepEqual(list.added, [])
    assert.deepEqual(list.missing, [])
    assert.deepEqual(list.ignored, [])
  })
})

test('списък: за модул на форма се добавят XML на собственика и всички файлове на формата', () => {
  withDump((root) => {
    const list = buildLoadList(root, ['Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl'])
    assert.deepEqual([...list.files].sort(), [
      'Catalogs/Контрагенти.xml',
      'Catalogs/Контрагенти/Forms/ФормаЕлемент.xml',
      'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form.xml',
      'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Items/Картинка/Picture.png',
      'Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl',
    ])
    assert.equal(list.added.length, 4)
    assert.ok(!list.added.includes('Catalogs/Контрагенти/Forms/ФормаЕлемент/Ext/Form/Module.bsl'))
    // Другата форма на същия обект и модулът на обекта не се пипат.
    assert.ok(!list.files.some((f) => f.includes('ФормаСписък') || f.endsWith('ObjectModule.bsl')))
  })
})

test('списък: обща форма и обикновена форма (без извлечения ѝ модул)', () => {
  withDump((root) => {
    const common = buildLoadList(root, ['CommonForms/Избор/Ext/Form.xml'])
    assert.deepEqual([...common.files].sort(), ['CommonForms/Избор.xml', 'CommonForms/Избор/Ext/Form.xml', 'CommonForms/Избор/Ext/Form/Module.bsl'])

    const ordinary = buildLoadList(root, ['Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form.bin'])
    assert.deepEqual([...ordinary.files].sort(), [
      'Catalogs/Контрагенти.xml',
      'Catalogs/Контрагенти/Forms/ФормаСписък.xml',
      'Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form.bin',
    ])

    const onlyExtracted = buildLoadList(root, ['Catalogs/Контрагенти/Forms/ФормаСписък/Ext/Form/Module.bsl'])
    assert.deepEqual(onlyExtracted.files, [])
    assert.match(onlyExtracted.ignored[0].reason, /Form\.bin/)
  })
})

test('списък: липсващи, служебни и повторени пътища; папка се разгъва', () => {
  withDump((root) => {
    const list = buildLoadList(root, [
      'Catalogs/Изтрит.xml',
      'ConfigDumpInfo.xml',
      '.onec-designer.json',
      'Catalogs/Валути.xml',
      'catalogs/валути.xml',
      'CommonModules/Общи',
    ])
    assert.deepEqual(list.missing, ['Catalogs/Изтрит.xml'])
    assert.deepEqual(list.ignored.map((i) => i.path).sort(), ['.onec-designer.json', 'ConfigDumpInfo.xml'])
    assert.deepEqual(list.files, ['Catalogs/Валути.xml', 'CommonModules/Общи/Ext/Module.bsl'])
    assert.deepEqual(list.added, [])
  })
})

test('списък: път извън експорта е грешка, не „липсващ“', () => {
  withDump((root) => {
    assert.throws(() => buildLoadList(root, ['../other/Configuration.xml']), PathError)
    assert.throws(() => buildLoadList(root, ['C:\\Windows\\win.ini']), PathError)
    assert.throws(() => buildLoadList(join(root, 'няма-такава'), ['Configuration.xml']), PathError)
  })
})
