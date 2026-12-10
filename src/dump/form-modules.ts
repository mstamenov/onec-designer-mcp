import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { extractFormModule } from './container.js'

/**
 * Обикновените форми се експортират като `…\Ext\Form.bin` и кодът на модула им е вътре в контейнера.
 * След експорт го изваждаме в `…\Ext\Form\Module.bsl` — на същото място, където платформата
 * записва модула на управляваните форми, така че търсенето и четенето не различават двата вида.
 */
export interface ExtractResult {
  /** Намерени Form.bin. */
  total: number
  /** Записани Module.bsl. */
  extracted: number
  /** Пропуснати, защото Module.bsl е по-нов от Form.bin (само при onlyChanged). */
  upToDate: number
  /** Форми без код в модула. */
  empty: number
  /** Изтрити Module.bsl на форми, които вече ги няма или са без код. */
  removed: number
  /** Form.bin, които не са разопаковани (пътят е спрямо корена на експорта). */
  failed: { path: string; error: string }[]
}

export const FORM_BIN = 'Form.bin'
export const MODULE_DIR = 'Form'
export const MODULE_FILE = 'Module.bsl'

/** Пътят до извлечения модул за даден Form.bin (и двата спрямо корена на експорта). */
export function modulePathFor(formBinRelPath: string): string {
  return formBinRelPath.replace(/Form\.bin$/i, `${MODULE_DIR}/${MODULE_FILE}`)
}

async function mtimeMs(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

export async function extractFormModules(root: string, options: { onlyChanged: boolean }): Promise<ExtractResult> {
  const result: ExtractResult = { total: 0, extracted: 0, upToDate: 0, empty: 0, removed: 0, failed: [] }

  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      // Папката може току-що да е изтрита от нас (Ext\Form на форма, останала без код).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    const names = new Set(entries.map((e) => e.name))

    if (names.has(FORM_BIN)) {
      await handleFormBin(dir)
    } else if (dir.endsWith(`${join('Ext', MODULE_DIR)}`) || dir.endsWith(`Ext/${MODULE_DIR}`)) {
      // …\Ext\Form\Module.bsl без Form.bin и без Form.xml до папката: формата е изтрита, модулът е наш остатък.
      const ext = join(dir, '..')
      if (names.has(MODULE_FILE) && !existsSync(join(ext, FORM_BIN)) && !existsSync(join(ext, 'Form.xml'))) {
        await rm(join(dir, MODULE_FILE), { force: true })
        result.removed++
        await rmdir(dir).catch(() => {})
        return
      }
    }

    for (const e of entries) {
      if (e.isDirectory() && !e.isSymbolicLink()) await walk(join(dir, e.name))
    }
  }

  async function handleFormBin(extDir: string): Promise<void> {
    result.total++
    const source = join(extDir, FORM_BIN)
    const targetDir = join(extDir, MODULE_DIR)
    const target = join(targetDir, MODULE_FILE)
    try {
      if (options.onlyChanged) {
        const [src, dst] = await Promise.all([mtimeMs(source), mtimeMs(target)])
        if (src !== null && dst !== null && dst >= src) {
          result.upToDate++
          return
        }
      }
      const module = extractFormModule(await readFile(source))
      if (module === null) {
        result.empty++
        if (existsSync(target)) {
          await rm(target, { force: true })
          result.removed++
          await rmdir(targetDir).catch(() => {})
        }
        return
      }
      await mkdir(targetDir, { recursive: true })
      await writeFile(target, module)
      result.extracted++
    } catch (err) {
      result.failed.push({
        path: relative(root, source).split('\\').join('/'),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  await walk(root)
  return result
}
