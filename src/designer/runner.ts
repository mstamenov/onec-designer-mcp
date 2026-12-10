import { execFile, spawn } from 'node:child_process'

export interface ProcessExit {
  exitCode: number | null
  /** Грешка при стартиране (напр. ENOENT), ако процесът изобщо не е тръгнал. */
  spawnError?: string
}

export interface RunningProcess {
  pid?: number
  done: Promise<ProcessExit>
  kill(): void
}

/** Стартира процес. Подменя се в тестовете. */
export type ProcessRunner = (exe: string, args: string[]) => RunningProcess

/**
 * Стартира 1cv8.exe с масив от аргументи, без shell: пътищата с интервали и кирилица
 * стигат до процеса непроменени и нищо от тях не се тълкува като команда.
 */
export const spawnRunner: ProcessRunner = (exe, args) => {
  const child = spawn(exe, args, { shell: false, windowsHide: true, stdio: 'ignore' })
  const done = new Promise<ProcessExit>((resolve) => {
    child.once('error', (err) => resolve({ exitCode: null, spawnError: (err as NodeJS.ErrnoException).code ?? 'spawn error' }))
    child.once('exit', (code) => resolve({ exitCode: code }))
  })
  return {
    pid: child.pid,
    done,
    kill: () => {
      child.kill()
    },
  }
}

export interface ProcessProbe {
  /** true, ако процес с този PID е жив и е 1cv8.exe. */
  isDesignerAlive(pid: number): Promise<boolean>
  /** Спира процес по PID (за задачи, останали от предишно стартиране на сървъра). */
  kill(pid: number): Promise<void>
}

export const systemProbe: ProcessProbe = {
  isDesignerAlive(pid) {
    if (process.platform !== 'win32') {
      try {
        process.kill(pid, 0)
        return Promise.resolve(true)
      } catch {
        return Promise.resolve(false)
      }
    }
    return new Promise((resolve) => {
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (err, stdout) => {
        resolve(!err && /^"1cv8c?\.exe"/im.test(stdout))
      })
    })
  },
  kill(pid) {
    if (process.platform !== 'win32') {
      try {
        process.kill(pid)
      } catch {
        /* вече го няма */
      }
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }, () => resolve())
    })
  },
}
