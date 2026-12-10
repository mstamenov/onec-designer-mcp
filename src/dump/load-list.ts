import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DUMP_META_FILE } from '../types.js'
import { FORM_BIN, MODULE_DIR, MODULE_FILE } from './form-modules.js'
import { MissingPathError, resolveInside, toRelative } from './safe-path.js'

/**
 * Списъкът за частично зареждане (`/LoadConfigFromFiles … -listFile`), построен от подадените пътища.
 * Всички пътища са спрямо корена на експорта, с прави наклонени черти.
 */
export interface LoadList {
  /** Файловете за зареждане: подадените плюс добавените заради формите. */
  files: string[]
  /** Добавени автоматично: XML на обекта-собственик и останалите файлове на всяка засегната форма. */
  added: string[]
  /** Подадени, но ги няма в експорта (напр. изтрити по git status). */
  missing: string[]
  /** Подадени, но не се зареждат. */
  ignored: { path: string; reason: string }[]
}

const SERVICE_FILES = new Set([DUMP_META_FILE.toLowerCase(), 'configdumpinfo.xml'])

interface FormRef {
  /** XML на обекта-собственик, напр. Catalogs/Контрагенти.xml. */
  ownerXml: string
  /** XML на самата форма, напр. Catalogs/Контрагенти/Forms/ФормаЕлемент.xml. */
  formXml: string
  /** Папката на формата, напр. Catalogs/Контрагенти/Forms/ФормаЕлемент. */
  formDir: string
}

const stripXml = (name: string) => name.replace(/\.xml$/i, '')

/**
 * Формата, към която принадлежи файлът, или null.
 * Йерархичният експорт е `Тип/Име/(Вид/Име)*`, затова `Forms` се търси само на четна позиция:
 * така обект с име „Forms“ не се бърка с папката на формите.
 */
export function formOf(relPath: string): FormRef | null {
  const segs = relPath.split('/')
  if (segs[0] === 'CommonForms' && segs.length >= 2) {
    const name = segs.length === 2 ? stripXml(segs[1]) : segs[1]
    const xml = `CommonForms/${name}.xml`
    return { ownerXml: xml, formXml: xml, formDir: `CommonForms/${name}` }
  }
  for (let i = 2; i + 1 < segs.length; i += 2) {
    if (segs[i] !== 'Forms') continue
    const name = i + 1 === segs.length - 1 ? stripXml(segs[i + 1]) : segs[i + 1]
    const base = segs.slice(0, i + 1).join('/')
    return { ownerXml: `${segs.slice(0, i).join('/')}.xml`, formXml: `${base}/${name}.xml`, formDir: `${base}/${name}` }
  }
  return null
}

function walkFiles(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue
    const path = join(dir, e.name)
    if (e.isDirectory()) walkFiles(path, out)
    else if (e.isFile()) out.push(path)
  }
}

/**
 * Проверява подадените пътища (само вътре в `dumpDir`), разгъва папките и допълва формите.
 * Хвърля PathError за път извън експорта; липсващите файлове не са грешка, а отиват в `missing`.
 */
export function buildLoadList(dumpDir: string, requested: readonly string[]): LoadList {
  const root = resolveInside(dumpDir, '')
  const files: string[] = []
  const seen = new Set<string>()
  const requestedKeys = new Set<string>()
  const missing: string[] = []
  const ignored: { path: string; reason: string }[] = []
  const forms = new Map<string, FormRef>()

  const isFile = (rel: string) => {
    try {
      return statSync(join(root, rel)).isFile()
    } catch {
      return false
    }
  }

  /** Причината файлът да не се зарежда, или null. */
  const ignoreReason = (rel: string): string | null => {
    if (SERVICE_FILES.has(rel.toLowerCase())) return 'служебен файл на експорта, не е част от конфигурацията'
    if (rel.toLowerCase().endsWith(`ext/${MODULE_DIR}/${MODULE_FILE}`.toLowerCase())) {
      const ext = join(root, rel, '..', '..')
      if (existsSync(join(ext, FORM_BIN)) && !existsSync(join(ext, 'Form.xml'))) {
        return 'извлечен модул на обикновена форма; кодът ѝ се зарежда от Form.bin'
      }
    }
    return null
  }

  const add = (rel: string, explicit: boolean): void => {
    const key = rel.toLowerCase()
    if (explicit) requestedKeys.add(key)
    if (seen.has(key)) return
    seen.add(key)
    const reason = ignoreReason(rel)
    if (reason) {
      if (explicit) ignored.push({ path: rel, reason })
      return
    }
    files.push(rel)
    const form = formOf(rel)
    if (form) forms.set(form.formDir.toLowerCase(), form)
  }

  for (const raw of requested) {
    let abs: string
    try {
      abs = resolveInside(dumpDir, raw)
    } catch (err) {
      if (err instanceof MissingPathError) {
        missing.push(raw.trim().split('\\').join('/'))
        continue
      }
      throw err
    }
    if (statSync(abs).isDirectory()) {
      const inside: string[] = []
      walkFiles(abs, inside)
      for (const f of inside) add(toRelative(root, f), true)
    } else {
      add(toRelative(root, abs), true)
    }
  }

  // За всяка засегната форма: XML на собственика, XML на формата и всичко в папката ѝ.
  for (const form of forms.values()) {
    for (const xml of [form.ownerXml, form.formXml]) if (isFile(xml)) add(xml, false)
    const dir = join(root, form.formDir)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      const inside: string[] = []
      walkFiles(dir, inside)
      for (const f of inside) add(toRelative(root, f), false)
    }
  }

  return { files, added: files.filter((f) => !requestedKeys.has(f.toLowerCase())), missing, ignored }
}
