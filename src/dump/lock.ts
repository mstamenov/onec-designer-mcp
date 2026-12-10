/**
 * Заключване „много четци / един писател“ за папката на експорта.
 *
 * При пълен експорт старата папка се заменя с новата чрез преименуване, а Windows не преименува
 * папка, в която има отворени файлове. Затова търсенията и четенията се броят като четци,
 * а смяната изчаква да приключат и задържа новите.
 */
class DumpLock {
  private readers = 0
  private writer = false

  private static sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }

  async read<T>(fn: () => Promise<T> | T): Promise<T> {
    while (this.writer) await DumpLock.sleep(50)
    this.readers++
    try {
      return await fn()
    } finally {
      this.readers--
    }
  }

  async write<T>(fn: () => Promise<T> | T, timeoutMs = 120_000): Promise<T> {
    while (this.writer) await DumpLock.sleep(50)
    this.writer = true
    try {
      const deadline = Date.now() + timeoutMs
      while (this.readers > 0) {
        if (Date.now() > deadline) throw new Error('Папката на експорта се чете твърде дълго; смяната е отказана')
        await DumpLock.sleep(50)
      }
      return await fn()
    } finally {
      this.writer = false
    }
  }
}

const locks = new Map<string, DumpLock>()

export function getDumpLock(dumpDir: string): DumpLock {
  const key = dumpDir.toLowerCase()
  let lock = locks.get(key)
  if (!lock) {
    lock = new DumpLock()
    locks.set(key, lock)
  }
  return lock
}
