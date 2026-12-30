/**
 * Контекст прогона: всё, что нужно обработчикам команд. Строится в runner/bootstrap,
 * живёт один шаг (Q1: один запуск = один шаг). Журнал задачи — через ctx.taskLog
 * (log-debug.txt / log-crash.txt), редакция — ctx.redact (секреты).
 */
import type { TResolvedSetting } from '../adapters/config.js';
import type { SecretRegistry } from '../adapters/redact.js';
import type { TTaskLog } from '../adapters/tasklog.js';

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
    /** Журнал задачи (debug/error → файлы в каталоге задачи). */
    taskLog: TTaskLog;
    /** Редакция текста перед любым выводом. */
    redact(text: string): string;
    /** Часы (инжектируются для тестов). */
    now(): Date;
    /** Причина crash (заполняется обработчиком crash; run завершается кодом 1). */
    crashReason?: string;
}
