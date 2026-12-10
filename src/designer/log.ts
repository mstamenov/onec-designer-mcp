import { existsSync, readFileSync } from 'node:fs'

export type LogEncoding = 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'utf-8' | 'windows-1251'

export interface DecodedLog {
  text: string
  encoding: LogEncoding
}

/**
 * Логът от /Out: първо BOM (UTF-8 / UTF-16), без BOM — UTF-8, а ако не е валиден UTF-8, windows-1251.
 */
export function decodeLog(bytes: Uint8Array): DecodedLog {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8-bom' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' }
  } catch {
    return { text: new TextDecoder('windows-1251').decode(bytes), encoding: 'windows-1251' }
  }
}

/** Чете и декодира лог файл. Липсващ или заключен файл дава празен текст. */
export function readLogFile(path: string): string {
  if (!existsSync(path)) return ''
  try {
    return decodeLog(readFileSync(path)).text
  } catch {
    return ''
  }
}

/** Последните `count` непразни накрая реда. */
export function tailLines(text: string, count = 50): string[] {
  const lines = text.split(/\r?\n/)
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  return lines.slice(-count)
}
