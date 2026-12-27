/**
 * Контекст прогона: всё, что нужно обработчикам команд. Строится в runner/bootstrap,
 * живёт один шаг (Q1: один запуск = один шаг). Логирование — через ctx.log (stderr,
 * при verbose), редакция — ctx.redact (секреты).
 */
import type { TResolvedSetting } from '../adapters/config.js';
import type { SecretRegistry } from '../adapters/redact.js';

export interface TRunContext {
    /** Имя задачи (последний сегмент пути). */
    taskName: string;
    /** Корень проекта (каталог flowdini.yaml). Для `<root>/.flowdini/*`. */
    projectRoot: string;
    /** Абсолютный путь каталога задачи. */
    taskPath: string;
    /** Корень knowledge или null. */
    knowledgeRoot: string | null;
    /** Скоуп знаний шага (имена файлов из knowledgeFileList). */
    knowledgeScope: Set<string>;
    /** Собранные настройки (шесть конфигов). */
    setting: TResolvedSetting;
    /** Реестр секретов (редакция вывода). */
    secrets: SecretRegistry;
    /** Печатать трассу команд в stderr. */
    verbose: boolean;
    /** Логирование (команды/инфо) — stderr, не данные. */
    log(kind: string, detail: string): void;
    /** Редакция текста перед любым выводом. */
    redact(text: string): string;
    /** Часы (инжектируются для тестов). */
    now(): Date;
    /** Причина crash (заполняется обработчиком crash; run завершается кодом 1). */
    crashReason?: string;
}
