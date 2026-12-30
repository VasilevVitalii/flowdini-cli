/**
 * Журнал задачи `<taskPath>/log-debug.txt`, `log-crash.txt` и (при --trace)
 * `log-trace.txt` (v5 §8). Одна строка на событие:
 * `[<локальное YYYY-MM-DDTHH:MM:SS>][DEBUG|ERROR][<секунд от старта>]<текст>`.
 * В debug-файл пишутся и DEBUG, и ERROR; в crash-файл — только ERROR. При trace
 * те же строки дополнительно в trace-файл, плюс блоки `[REQUEST TO <role>]` /
 * `[RECEIVE FROM <role>]` с полным JSON промта/ответа LLM. Секунды — целые, от
 * момента создания логгера (старт прогона). Текст редактируется реестром секретов
 * до записи. Логгер best-effort: не роняет прогон.
 */
import { join } from 'node:path';
import { atomicAppend } from './fs/atomic.js';
import type { TRedact } from './redact.js';

export interface TTaskLog {
    debug(msg: string): void;
    error(msg: string): void;
    /** Полный промт LLM (JSON). Только trace-файл, при включённом trace. */
    request(role: string, text: string): void;
    /** Полный ответ LLM (JSON). Только trace-файл, при включённом trace. */
    response(role: string, text: string): void;
}

export interface TTaskLogOpts {
    trace?: boolean;
    now?: () => Date;
}

/** Локальная метка времени `YYYY-MM-DDTHH:MM:SS` (не UTC, без миллисекунд). */
function localStamp(d: Date): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function makeTaskLog(taskPath: string, redact: TRedact, opts: TTaskLogOpts = {}): TTaskLog {
    const trace = opts.trace === true;
    const now = opts.now ?? (() => new Date());
    const startMs = now().getTime();
    const debugFile = join(taskPath, 'log-debug.txt');
    const crashFile = join(taskPath, 'log-crash.txt');
    const traceFile = join(taskPath, 'log-trace.txt');

    const append = (file: string, text: string): void => {
        try {
            atomicAppend(file, text);
        } catch {
            /* журнал не должен ронять прогон */
        }
    };

    const write = (file: string, level: 'DEBUG' | 'ERROR', msg: string): void => {
        const d = now();
        const elapsed = Math.floor((d.getTime() - startMs) / 1000);
        append(file, `[${localStamp(d)}][${level}][${elapsed}]${redact(msg)}\n`);
    };

    return {
        debug: (msg) => {
            write(debugFile, 'DEBUG', msg);
            if (trace) write(traceFile, 'DEBUG', msg);
        },
        error: (msg) => {
            write(debugFile, 'ERROR', msg);
            write(crashFile, 'ERROR', msg);
            if (trace) write(traceFile, 'ERROR', msg);
        },
        request: (role, text) => {
            if (!trace) return;
            append(traceFile, `[REQUEST TO ${role}]\n${redact(text)}\n`);
        },
        response: (role, text) => {
            if (!trace) return;
            append(traceFile, `[RECEIVE FROM ${role}]\n${redact(text)}\n`);
        },
    };
}
