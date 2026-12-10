import { inflateRawSync } from 'node:zlib'

/**
 * Четене на контейнера на 1С (формат „v8 container“), в който /DumpConfigToFiles записва
 * обикновените форми като Form.bin. Вътре има два файла: `form` (описание на формата)
 * и `module` (кодът на модула като UTF-8 текст).
 *
 * Структура:
 *   заглавие (16 байта): адрес на свободен блок, размер на блок, версия, резерв
 *   блок: "\r\n" + hex(размер на документа) + " " + hex(размер на блока) + " " + hex(следващ блок) + " \r\n" + данни
 *   първият блок (адрес 16) е съдържанието: записи по 12 байта (адрес на заглавие, адрес на данни, 0x7fffffff)
 *   заглавието на файл: 20 байта дати/резерв + името в UTF-16LE
 */

const END = 0x7fffffff
const CONTAINER_HEADER = 16
const BLOCK_HEADER = 31
const BLOCK_HEADER_RE = /^\r\n([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) \r\n$/i

export class ContainerError extends Error {}

function readDocument(buf: Buffer, start: number): Buffer {
  const parts: Buffer[] = []
  let addr = start
  let total: number | null = null
  let got = 0
  // Защита от зациклени вериги в повреден файл.
  for (let guard = 0; addr !== END; guard++) {
    if (guard > 100000) throw new ContainerError('зациклена верига от блокове')
    if (addr < CONTAINER_HEADER || addr + BLOCK_HEADER > buf.length) throw new ContainerError('адрес на блок извън файла')
    const m = BLOCK_HEADER_RE.exec(buf.toString('latin1', addr, addr + BLOCK_HEADER))
    if (!m) throw new ContainerError('невалидно заглавие на блок')
    const docSize = parseInt(m[1], 16)
    const blockSize = parseInt(m[2], 16)
    const next = parseInt(m[3], 16)
    if (total === null) total = docSize
    const take = Math.min(blockSize, total - got)
    const dataStart = addr + BLOCK_HEADER
    if (take < 0 || dataStart + take > buf.length) throw new ContainerError('данните на блока са извън файла')
    parts.push(buf.subarray(dataStart, dataStart + take))
    got += take
    if (got >= total) break
    addr = next
  }
  return Buffer.concat(parts)
}

/** Файловете в контейнера по име. Хвърля ContainerError, ако форматът не е разпознат. */
export function unpackContainer(buf: Buffer): Map<string, Buffer> {
  if (buf.length < CONTAINER_HEADER + BLOCK_HEADER) throw new ContainerError('файлът е твърде къс за контейнер')
  const toc = readDocument(buf, CONTAINER_HEADER)
  const files = new Map<string, Buffer>()
  for (let i = 0; i + 12 <= toc.length; i += 12) {
    const headerAddr = toc.readUInt32LE(i)
    const bodyAddr = toc.readUInt32LE(i + 4)
    if (toc.readUInt32LE(i + 8) !== END) break
    const header = readDocument(buf, headerAddr)
    if (header.length < 20) throw new ContainerError('невалидно заглавие на файл')
    const name = header.subarray(20).toString('utf16le').replace(/\0+$/, '')
    files.set(name, bodyAddr === END ? Buffer.alloc(0) : readDocument(buf, bodyAddr))
  }
  if (!files.size) throw new ContainerError('контейнерът е празен')
  return files
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])

function isValidUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * Кодът на модула от Form.bin като байтове в UTF-8 с BOM (както платформата записва .bsl файловете),
 * или null, ако модулът е празен.
 */
export function extractFormModule(formBin: Buffer): Buffer | null {
  const files = unpackContainer(formBin)
  let body = files.get('module')
  if (!body) throw new ContainerError('в контейнера няма част "module"')
  if (!isValidUtf8(body)) {
    // В .cf файловете частите са компресирани; при експорт във файлове не са, но за всеки случай.
    try {
      body = inflateRawSync(body)
    } catch {
      throw new ContainerError('частта "module" не е текст')
    }
    if (!isValidUtf8(body)) throw new ContainerError('частта "module" не е текст')
  }
  const hasBom = body.length >= 3 && body.subarray(0, 3).equals(UTF8_BOM)
  const text = hasBom ? body.subarray(3) : body
  if (!text.toString('utf-8').trim()) return null
  return hasBom ? body : Buffer.concat([UTF8_BOM, body])
}
