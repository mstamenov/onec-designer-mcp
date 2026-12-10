import type { ErrorCode, ErrorReason } from '../types.js'

export type Operation = 'repo_update' | 'dump_config' | 'load_config' | 'update_db_config'

interface Rule {
  code: ErrorCode
  message: string
  patterns: RegExp[]
  /**
   * true: текстът излиза и при успешен експорт на база, която е свързана с хранилище,
   * но командата е без параметри за хранилище. Тогава е грешка само при repo_update.
   */
  onlyFor?: Operation
}

/*
 * Текстовете са на езика на интерфейса на платформата. Отбелязаните с [реален] са взети от
 * истински логове (8.3.25, български интерфейс); останалите са по документация и по руските
 * съобщения на платформата и предстои да се потвърдят при ръчния тест.
 *
 * Редът е важен: по-конкретните правила са първи.
 */
/**
 * Излиза, когато базата е вързана към хранилище, а командата е без параметри за хранилище.
 * При обновяване от хранилището и при зареждане от файлове е грешка; при експорт е само предупреждение.
 */
const REPOSITORY_LINK_PATTERNS = [
  /Връзка с хранилището на конфи\S+ не е зададена/i, // [реален] (с правописната грешка в платформата)
  /не подключена к хранилищу/i,
  /Не задана связь с хранилищем/i,
  /not (connected|bound) to (the )?(configuration )?repository/i,
]

const RULES: Rule[] = [
  {
    code: 'infobase_not_found',
    message: 'Информационната база не е намерена. Проверете пътя (infobase) в конфигурацията.',
    patterns: [
      /Информационната база не е намерена/i, // [реален]
      /Информационная база не обнаружена/i,
      /Файл базы данных не найден/i,
      /Infobase (was )?not found/i,
    ],
  },
  {
    code: 'infobase_locked',
    message: 'Базата е заключена или вече е отворена в Конфигуратора. Затворете Конфигуратора и опитайте пак.',
    patterns: [
      /Грешка при заключването на информационната база за конфигуриране/i, // [реален]
      /вече да е отворена от Конфигуратора/i, // [реален]
      /Ошибка блокировки информационной базы для конфигурирования/i,
      /уже открыта в Конфигураторе/i,
      /Монопольн\S+ (режим|блокировк)/i,
      /Error locking the infobase for configuration/i,
    ],
  },
  {
    code: 'repository_auth_failed',
    message: 'Грешен потребител или парола за хранилището.',
    patterns: [
      /(хранилищ)[^\n]*(аутентификац|идентификац|парол|удостовер|не е идентифициран)/i,
      /(аутентификац|идентификац|удостовер)[^\n]*(хранилищ)/i,
      /Ошибка аутентификации в хранилище/i,
      /repository[^\n]*(authentication|password|user name)/i,
    ],
  },
  {
    code: 'auth_failed',
    message: 'Грешен потребител или парола за базата.',
    patterns: [
      /Потребителя на ИБ не е идентифициран/i, // [реален]
      /Пользователь ИБ не идентифицирован/i,
      /Идентификация пользователя не выполнена/i,
      /Неправильное имя или пароль пользователя/i,
      /Infobase user (is )?not (identified|authenticated)/i,
    ],
  },
  {
    code: 'objects_locked',
    message: 'В базата има захванати обекти, които пречат на обновяването от хранилището.',
    patterns: [
      /захвачен/i,
      /захванат/i,
      /заети обекти/i,
      /(objects?|object is) (are )?locked/i,
    ],
  },
  {
    code: 'repository_not_bound',
    message: 'Базата не е свързана с хранилище.',
    onlyFor: 'repo_update',
    patterns: REPOSITORY_LINK_PATTERNS,
  },
  {
    code: 'repository_bound',
    message:
      'Базата е вързана към хранилище на конфигурацията; в такава база не се зарежда от файлове. Проверете в Конфигуратора състоянието на основната конфигурация.',
    onlyFor: 'load_config',
    patterns: REPOSITORY_LINK_PATTERNS,
  },
]

/**
 * Разпознатата причина за грешка в лога, или null. За `dump_config` правилата с
 * `onlyFor: 'repo_update'` не важат (там са само предупреждение).
 */
export function classifyLog(text: string, operation: Operation): ErrorReason | null {
  for (const rule of RULES) {
    if (rule.onlyFor && rule.onlyFor !== operation) continue
    if (rule.patterns.some((p) => p.test(text))) return { code: rule.code, message: rule.message }
  }
  return null
}

/** Редовете от лога, които са само предупреждение за дадената операция. */
export function logWarnings(text: string, operation: Operation): string[] {
  const matches = (rule: Rule, line: string) => rule.patterns.some((p) => p.test(line))
  const out = new Set<string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    // Предупреждение е ред, който е грешка само за друга операция, но не и за тази.
    const errorHere = RULES.some((r) => (!r.onlyFor || r.onlyFor === operation) && matches(r, line))
    const errorElsewhere = RULES.some((r) => r.onlyFor && r.onlyFor !== operation && matches(r, line))
    if (errorElsewhere && !errorHere) out.add(line)
  }
  return [...out]
}

/**
 * Изводът за една стъпка: exit code 0 не е достатъчен за успех, проверява се и логът.
 */
export function judgeStep(exitCode: number | null, logText: string, operation: Operation): ErrorReason | null {
  const reason = classifyLog(logText, operation)
  if (reason) return reason
  if (exitCode !== 0) {
    const last = logText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join(' ')
    return {
      code: 'unknown_error',
      message: `1cv8.exe завърши с код ${exitCode ?? 'неизвестен'}${last ? `: ${last}` : ' и празен лог'}`,
    }
  }
  if (operation !== 'dump_config') {
    // Обновяването (от хранилище и на БД) и зареждането нямат резултат на диска, по който да се провери, затова ред,
    // започващ с „Грешка“/„Ошибка“, се приема за неуспех и при код 0.
    const line = logText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^(Грешка|Ошибка|Error)(?!\p{L})/iu.test(l))
    if (line) return { code: 'unknown_error', message: line }
  }
  return null
}
