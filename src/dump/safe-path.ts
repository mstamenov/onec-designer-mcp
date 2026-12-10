import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export class PathError extends Error {}

/** Пътят е допустим, но такъв файл няма. */
export class MissingPathError extends PathError {}

/** true, ако `child` е `parent` или е вътре в него (Windows: без значение от регистъра). */
export function isInside(parent: string, child: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const rel = relative(norm(parent), norm(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Превръща път спрямо `root` (dumpDir на клиента) в абсолютен, като гарантира, че остава вътре.
 * Отказва абсолютни пътища, пътища с буква на диск, UNC, `..` и symlink/junction, които водят навън.
 * Файлът трябва да съществува.
 */
export function resolveInside(root: string, relPath: string): string {
  if (typeof relPath !== 'string') throw new PathError('Пътят трябва да е низ')
  if (relPath.includes('\0')) throw new PathError('Невалиден път')
  const cleaned = relPath.trim()
  if (
    isAbsolute(cleaned) ||
    /^[a-zA-Z]:/.test(cleaned) || // C:foo и C:\foo
    /^[\\/]/.test(cleaned) || // \foo, /foo, \\server\share
    cleaned.startsWith('~')
  ) {
    throw new PathError('Позволени са само пътища спрямо папката на експорта, не абсолютни')
  }
  const segments = cleaned.split(/[\\/]+/)
  if (segments.includes('..')) throw new PathError('Пътят не може да съдържа ".."')

  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    throw new PathError('Папката на експорта не съществува. Пуснете първо dump_config.')
  }
  const candidate = resolve(realRoot, segments.join(sep))
  if (!isInside(realRoot, candidate)) throw new PathError('Пътят излиза извън папката на експорта')

  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    throw new MissingPathError(`Няма такъв файл в експорта: ${cleaned}`)
  }
  // realpath следва symlink-ове и junction-и: ако целта е навън, отказваме.
  if (!isInside(realRoot, real)) throw new PathError('Пътят води извън папката на експорта')
  return real
}

/** Път спрямо корена с прави наклонени черти, за връщане в резултатите. */
export function toRelative(root: string, absolute: string): string {
  return relative(root, absolute).split('\\').join('/')
}
