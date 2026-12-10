import { XMLParser } from 'fast-xml-parser'

/**
 * Видовете обекти в Configuration.xml: таг в ChildObjects → папка в експорта и имена
 * на български и руски (за филтъра `type` на list_objects).
 */
const TYPES: Record<string, { dir: string; names: string[] }> = {
  Subsystem: { dir: 'Subsystems', names: ['Подсистеми', 'Подсистемы'] },
  CommonModule: { dir: 'CommonModules', names: ['Общи модули', 'Общие модули'] },
  SessionParameter: { dir: 'SessionParameters', names: ['Параметри на сеанса', 'Параметры сеанса'] },
  Role: { dir: 'Roles', names: ['Роли'] },
  CommonAttribute: { dir: 'CommonAttributes', names: ['Общи реквизити', 'Общие реквизиты'] },
  ExchangePlan: { dir: 'ExchangePlans', names: ['Планове за обмен', 'Планы обмена'] },
  FilterCriterion: { dir: 'FilterCriteria', names: ['Критерии за подбор', 'Критерии отбора'] },
  EventSubscription: { dir: 'EventSubscriptions', names: ['Абонаменти за събития', 'Подписки на события'] },
  ScheduledJob: { dir: 'ScheduledJobs', names: ['Регламентни задания', 'Регламентные задания'] },
  FunctionalOption: { dir: 'FunctionalOptions', names: ['Функционални опции', 'Функциональные опции'] },
  FunctionalOptionsParameter: { dir: 'FunctionalOptionsParameters', names: ['Параметры функциональных опций'] },
  DefinedType: { dir: 'DefinedTypes', names: ['Определяеми типове', 'Определяемые типы'] },
  SettingsStorage: { dir: 'SettingsStorages', names: ['Хранилища на настройки', 'Хранилища настроек'] },
  CommonForm: { dir: 'CommonForms', names: ['Общи форми', 'Общие формы'] },
  CommonCommand: { dir: 'CommonCommands', names: ['Общи команди', 'Общие команды'] },
  CommandGroup: { dir: 'CommandGroups', names: ['Групи команди', 'Группы команд'] },
  CommonTemplate: { dir: 'CommonTemplates', names: ['Общи макети', 'Общие макеты'] },
  CommonPicture: { dir: 'CommonPictures', names: ['Общи картинки', 'Общие картинки'] },
  XDTOPackage: { dir: 'XDTOPackages', names: ['XDTO пакети', 'XDTO-пакеты'] },
  WebService: { dir: 'WebServices', names: ['Web услуги', 'Web-сервисы'] },
  HTTPService: { dir: 'HTTPServices', names: ['HTTP услуги', 'HTTP-сервисы'] },
  WSReference: { dir: 'WSReferences', names: ['WS-ссылки'] },
  StyleItem: { dir: 'StyleItems', names: ['Елементи на стила', 'Элементы стиля'] },
  Style: { dir: 'Styles', names: ['Стилове', 'Стили'] },
  Language: { dir: 'Languages', names: ['Езици', 'Языки'] },
  Interface: { dir: 'Interfaces', names: ['Интерфейси', 'Интерфейсы'] },
  Constant: { dir: 'Constants', names: ['Константи', 'Константы'] },
  Catalog: { dir: 'Catalogs', names: ['Справочници', 'Справочники'] },
  Document: { dir: 'Documents', names: ['Документи', 'Документы'] },
  DocumentNumerator: { dir: 'DocumentNumerators', names: ['Нумератори', 'Нумераторы документов'] },
  Sequence: { dir: 'Sequences', names: ['Последователности', 'Последовательности'] },
  DocumentJournal: { dir: 'DocumentJournals', names: ['Журнали на документи', 'Журналы документов'] },
  Enum: { dir: 'Enums', names: ['Изброявания', 'Перечисления'] },
  Report: { dir: 'Reports', names: ['Отчети', 'Отчеты'] },
  DataProcessor: { dir: 'DataProcessors', names: ['Обработки'] },
  ChartOfCharacteristicTypes: { dir: 'ChartsOfCharacteristicTypes', names: ['Планове на видове характеристики', 'Планы видов характеристик'] },
  ChartOfAccounts: { dir: 'ChartsOfAccounts', names: ['Сметкопланове', 'Планы счетов'] },
  ChartOfCalculationTypes: { dir: 'ChartsOfCalculationTypes', names: ['Планове на видове изчисления', 'Планы видов расчета'] },
  InformationRegister: { dir: 'InformationRegisters', names: ['Регистри за сведения', 'Регистры сведений'] },
  AccumulationRegister: { dir: 'AccumulationRegisters', names: ['Регистри за натрупване', 'Регистры накопления'] },
  AccountingRegister: { dir: 'AccountingRegisters', names: ['Счетоводни регистри', 'Регистры бухгалтерии'] },
  CalculationRegister: { dir: 'CalculationRegisters', names: ['Регистри за изчисления', 'Регистры расчета'] },
  BusinessProcess: { dir: 'BusinessProcesses', names: ['Бизнес процеси', 'Бизнес-процессы'] },
  Task: { dir: 'Tasks', names: ['Задачи'] },
  ExternalDataSource: { dir: 'ExternalDataSources', names: ['Външни източници на данни', 'Внешние источники данных'] },
}

export interface ObjectGroup {
  type: string
  /** Папката на този вид обекти в експорта. */
  dir: string
  count: number
  names: string[]
}

const norm = (s: string) => s.toLocaleLowerCase().replace(/[\s_-]+/g, '')

/** Тагът от Configuration.xml за подаден тип: `Catalog`, `Catalogs`, `Справочници`, `Справочники`… */
export function resolveType(input: string, known: Iterable<string>): string | null {
  const q = norm(input)
  for (const tag of known) {
    const meta = TYPES[tag]
    const candidates = [tag, `${tag}s`, meta?.dir ?? '', ...(meta?.names ?? [])]
    if (candidates.some((c) => c && norm(c) === q)) return tag
  }
  return null
}

export interface ConfigurationObjects {
  name: string | null
  groups: ObjectGroup[]
}

/** Обектите от Configuration.xml (Configuration/ChildObjects), групирани по вид. */
export function parseConfigurationObjects(xml: string): ConfigurationObjects {
  const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false, trimValues: true })
  const doc = parser.parse(xml) as Record<string, unknown>
  const meta = doc.MetaDataObject as Record<string, unknown> | undefined
  const configuration = meta?.Configuration as Record<string, unknown> | undefined
  if (!configuration) throw new Error('Configuration.xml няма очакваната структура (MetaDataObject/Configuration)')

  const properties = configuration.Properties as Record<string, unknown> | undefined
  const name = typeof properties?.Name === 'string' ? properties.Name : null

  const child = configuration.ChildObjects
  const groups: ObjectGroup[] = []
  if (typeof child === 'object' && child !== null) {
    for (const [tag, value] of Object.entries(child as Record<string, unknown>)) {
      const names = (Array.isArray(value) ? value : [value]).map((v) => String(v)).filter(Boolean)
      groups.push({ type: tag, dir: TYPES[tag]?.dir ?? `${tag}s`, count: names.length, names })
    }
  }
  return { name, groups }
}
