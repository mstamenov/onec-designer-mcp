import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatCommand, redact, type DesignerCommand } from './designer/args.js'
import { judgeStep, logWarnings } from './designer/errors.js'
import { readLogFile, tailLines } from './designer/log.js'
import { spawnRunner, systemProbe, type ProcessProbe, type ProcessRunner, type RunningProcess } from './designer/runner.js'
import type { ErrorReason, JobKind, JobRecord, JobStepRecord } from './types.js'

const MAX_STORED_JOBS = 200

export interface StepContext {
  job: JobRecord
  note(text: string): void
  warn(text: string): void
  setResult(patch: Record<string, unknown>): void
}

/** Една стъпка = едно стартиране на 1cv8.exe плюс обработката след него. */
export interface StepSpec {
  name: JobStepRecord['name']
  exe: string
  /** Строи командата непосредствено преди стартирането. Командата съдържа паролите и живее само в паметта. */
  prepare(ctx: StepContext, rawLogPath: string): DesignerCommand | Promise<DesignerCommand>
  /** След успешно завършване на процеса. Хвърлена грешка проваля задачата. */
  onSuccess?(ctx: StepContext): Promise<void>
  /** Почистване при неуспех, отказ или таймаут на тази стъпка. */
  onFailure?(ctx: StepContext): Promise<void>
}

export interface JobSpec {
  clientId: string
  kind: JobKind
  steps: StepSpec[]
  timeoutMs: number
  /** Паролите на клиента: изчистват се от всичко, което се записва или връща. */
  secrets: string[]
}

/** Грешка от стъпка с готова причина за потребителя. */
export class StepError extends Error {
  constructor(public readonly reason: ErrorReason) {
    super(reason.message)
  }
}

export class ClientBusyError extends Error {
  constructor(
    public readonly clientId: string,
    public readonly jobId: string,
    detail = '',
  ) {
    super(`За клиент "${clientId}" вече се изпълнява задача ${jobId}.${detail ? ` ${detail}` : ''}`)
  }
}

interface ActiveJob {
  job: JobRecord
  proc?: RunningProcess
  cancelled: boolean
  timedOut: boolean
  secrets: string[]
  done: Promise<void>
}

export interface JobManagerOptions {
  runner?: ProcessRunner
  probe?: ProcessProbe
}

function newJobId(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/**
 * Асинхронни задачи: една на клиент в даден момент, с таймаут и отказ.
 * Състоянието се пази в workDir\jobs.json, за да оцелее при рестарт на сървъра.
 */
export class JobManager {
  private readonly jobs = new Map<string, JobRecord>()
  /** Задачи, които този процес изпълнява в момента, по клиент. */
  private readonly active = new Map<string, ActiveJob>()
  /** Задачи от предишно стартиране, чийто 1cv8.exe може още да е жив, по клиент. */
  private readonly orphans = new Map<string, { jobId: string; pid: number }>()
  private readonly runner: ProcessRunner
  private readonly probe: ProcessProbe
  private readonly stateFile: string

  constructor(
    public readonly workDir: string,
    options: JobManagerOptions = {},
  ) {
    this.runner = options.runner ?? spawnRunner
    this.probe = options.probe ?? systemProbe
    this.stateFile = join(workDir, 'jobs.json')
    this.load()
  }

  private load(): void {
    if (!existsSync(this.stateFile)) return
    let stored: unknown
    try {
      stored = JSON.parse(readFileSync(this.stateFile, 'utf-8'))
    } catch {
      return
    }
    const list = (stored as { jobs?: unknown })?.jobs
    if (!Array.isArray(list)) return
    let changed = false
    for (const job of list as JobRecord[]) {
      if (!job || typeof job.id !== 'string') continue
      if (job.status === 'running' || job.status === 'queued') {
        // Сървърът е бил рестартиран, докато задачата е вървяла: изходът ѝ не е известен.
        job.status = 'unknown'
        job.notes = [...(job.notes ?? []), 'Сървърът е бил рестартиран по време на задачата; резултатът ѝ не е известен.']
        if (typeof job.pid === 'number') this.orphans.set(job.clientId, { jobId: job.id, pid: job.pid })
        changed = true
      }
      this.jobs.set(job.id, job)
    }
    if (changed) this.save()
  }

  private save(): void {
    const all = [...this.jobs.values()]
    const kept = all.slice(-MAX_STORED_JOBS)
    if (kept.length !== all.length) {
      this.jobs.clear()
      for (const j of kept) this.jobs.set(j.id, j)
    }
    mkdirSync(this.workDir, { recursive: true })
    const tmp = `${this.stateFile}.tmp`
    writeFileSync(tmp, JSON.stringify({ jobs: kept }, null, 2))
    renameSync(tmp, this.stateFile)
  }

  get(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId)
  }

  /** Обещание, което се изпълнява, когато задачата приключи (за тестове и за последователни операции). */
  whenDone(jobId: string): Promise<void> {
    for (const a of this.active.values()) if (a.job.id === jobId) return a.done
    return Promise.resolve()
  }

  /** Стартира задача и веднага връща записа ѝ. Хвърля ClientBusyError, ако клиентът е зает. */
  async start(spec: JobSpec): Promise<JobRecord> {
    const orphan = this.orphans.get(spec.clientId)
    if (orphan) {
      if (await this.probe.isDesignerAlive(orphan.pid)) {
        throw new ClientBusyError(
          spec.clientId,
          orphan.jobId,
          'Процесът ѝ е останал от предишно стартиране на сървъра и още работи; изчакайте го или го спрете с cancel_job.',
        )
      }
      this.orphans.delete(spec.clientId)
    }
    const busy = this.active.get(spec.clientId)
    if (busy) throw new ClientBusyError(spec.clientId, busy.job.id)

    const id = newJobId()
    const job: JobRecord = {
      id,
      clientId: spec.clientId,
      kind: spec.kind,
      status: 'queued',
      createdAt: new Date().toISOString(),
      logPath: join(this.workDir, 'logs', spec.clientId, `${id}.log`),
      steps: [],
      warnings: [],
      notes: [],
    }
    this.jobs.set(id, job)
    const active: ActiveJob = { job, cancelled: false, timedOut: false, secrets: spec.secrets, done: Promise.resolve() }
    this.active.set(spec.clientId, active)
    this.save()
    active.done = this.run(active, spec).catch((err) => {
      // Не би трябвало да стигаме дотук; пазим сървъра от необработено отхвърляне.
      job.status = 'failed'
      job.error = { code: 'unknown_error', message: redact(err instanceof Error ? err.message : String(err), spec.secrets) }
      job.finishedAt = new Date().toISOString()
      this.active.delete(spec.clientId)
      this.save()
    })
    return job
  }

  private async run(active: ActiveJob, spec: JobSpec): Promise<void> {
    const { job } = active
    const clean = (text: string) => redact(text, spec.secrets)
    const ctx: StepContext = {
      job,
      note: (text) => {
        job.notes.push(clean(text))
      },
      warn: (text) => {
        job.warnings.push(clean(text))
      },
      setResult: (patch) => {
        job.result = { ...(job.result ?? {}), ...patch }
      },
    }
    const fail = (reason: ErrorReason) => {
      job.status = 'failed'
      job.error = { code: reason.code, message: clean(reason.message) }
    }

    mkdirSync(dirname(job.logPath), { recursive: true })
    job.status = 'running'
    job.startedAt = new Date().toISOString()
    this.save()

    const timer = setTimeout(() => {
      active.timedOut = true
      active.proc?.kill()
    }, spec.timeoutMs)

    try {
      for (let i = 0; i < spec.steps.length; i++) {
        const step = spec.steps[i]
        if (active.cancelled) {
          job.status = 'cancelled'
          break
        }
        if (active.timedOut) {
          job.status = 'timeout'
          break
        }

        const rawLog = join(dirname(job.logPath), `${job.id}.step${i + 1}.raw.log`)
        let command: DesignerCommand
        try {
          command = await step.prepare(ctx, rawLog)
        } catch (err) {
          fail(reasonOf(err))
          await step.onFailure?.(ctx).catch(() => {})
          break
        }

        const record: JobStepRecord = {
          name: step.name,
          command: formatCommand(step.exe, command.maskedArgs),
          startedAt: new Date().toISOString(),
        }
        job.steps.push(record)

        const proc = this.runner(step.exe, command.args)
        active.proc = proc
        job.pid = proc.pid
        this.save()
        // Отказ или таймаут, дошли докато командата се е подготвяла: процесът още не е бил стартиран, за да го спрат.
        if (active.cancelled || active.timedOut) proc.kill()
        const exit = await proc.done
        active.proc = undefined
        delete job.pid
        record.exitCode = exit.exitCode
        record.finishedAt = new Date().toISOString()
        job.exitCode = exit.exitCode

        // Логът на 1С се прехвърля в общия лог на задачата (UTF-8, с изчистени пароли).
        const logText = clean(readLogFile(rawLog))
        appendFileSync(
          job.logPath,
          `=== ${step.name}: код ${exit.exitCode ?? '-'}${exit.spawnError ? ` (${exit.spawnError})` : ''} ===\n${logText.trimEnd()}\n`,
        )
        rmSync(rawLog, { force: true })

        if (active.timedOut || active.cancelled) {
          job.status = active.timedOut ? 'timeout' : 'cancelled'
          await step.onFailure?.(ctx).catch(() => {})
          break
        }
        if (exit.spawnError) {
          fail(
            exit.spawnError === 'ENOENT'
              ? { code: 'platform_not_found', message: `Не е намерен 1cv8.exe: ${step.exe}` }
              : { code: 'unknown_error', message: `1cv8.exe не можа да се стартира (${exit.spawnError})` },
          )
          await step.onFailure?.(ctx).catch(() => {})
          break
        }
        const reason = judgeStep(exit.exitCode, logText, step.name)
        if (reason) {
          fail(reason)
          await step.onFailure?.(ctx).catch(() => {})
          break
        }
        for (const w of logWarnings(logText, step.name)) ctx.warn(w)

        if (step.onSuccess) {
          this.save()
          try {
            await step.onSuccess(ctx)
          } catch (err) {
            fail(reasonOf(err))
            await step.onFailure?.(ctx).catch(() => {})
            break
          }
        }
      }
      if (job.status === 'running') job.status = 'succeeded'
      if (job.status === 'timeout') {
        job.error = {
          code: 'unknown_error',
          message: `Задачата надхвърли таймаута от ${Math.round(spec.timeoutMs / 60000)} мин. и процесът беше спрян.`,
        }
      }
    } finally {
      clearTimeout(timer)
      job.finishedAt = new Date().toISOString()
      this.active.delete(spec.clientId)
      this.save()
    }
  }

  /** Спира задача. Връща кратко описание на стореното. */
  async cancel(jobId: string): Promise<{ cancelled: boolean; message: string }> {
    const job = this.jobs.get(jobId)
    if (!job) return { cancelled: false, message: `Няма задача ${jobId}` }

    const active = this.active.get(job.clientId)
    if (active && active.job.id === jobId) {
      active.cancelled = true
      if (active.proc) {
        active.proc.kill()
        return { cancelled: true, message: 'Процесът е спрян.' }
      }
      return { cancelled: true, message: 'Отказът е заявен; 1cv8.exe вече не работи и задачата довършва обработката.' }
    }

    const orphan = this.orphans.get(job.clientId)
    if (orphan && orphan.jobId === jobId) {
      if (await this.probe.isDesignerAlive(orphan.pid)) {
        await this.probe.kill(orphan.pid)
        job.status = 'cancelled'
        job.finishedAt = new Date().toISOString()
        job.notes.push('Процесът, останал от предишно стартиране на сървъра, беше спрян.')
        this.orphans.delete(job.clientId)
        this.save()
        return { cancelled: true, message: 'Останалият от предишно стартиране процес е спрян.' }
      }
      this.orphans.delete(job.clientId)
    }
    return { cancelled: false, message: `Задачата не се изпълнява (състояние: ${job.status}).` }
  }

  /** Последните редове от лога на задачата: общият лог плюс текущия, още незавършен лог на 1С. */
  logTail(job: JobRecord, count = 50): string[] {
    let text = existsSync(job.logPath) ? readFileSync(job.logPath, 'utf-8') : ''
    const active = this.active.get(job.clientId)
    if (active && active.job.id === job.id && job.steps.length) {
      const raw = join(dirname(job.logPath), `${job.id}.step${job.steps.length}.raw.log`)
      text += redact(readLogFile(raw), active.secrets)
    }
    return tailLines(text, count)
  }
}

function reasonOf(err: unknown): ErrorReason {
  if (err instanceof StepError) return err.reason
  return { code: 'unknown_error', message: err instanceof Error ? err.message : String(err) }
}
