/**
 * Вывод CLI (v5 §9): данные — stdout, логи/ошибки — stderr. Редакция секретов
 * применяется к логам/ошибкам. Журнал задачи ведётся отдельно (adapters/tasklog).
 */
import type { TRedact } from '../adapters/redact.js';

export interface TCliOutput {
    /** Данные (stdout) — не логи. */
    stdout(text: string): void;
    /** Инфо-строка (stderr). */
    info(text: string): void;
    /** Ошибка (stderr). */
    error(text: string): void;
}

export function makeOutput(opts: { redact: TRedact }): TCliOutput {
    const { redact } = opts;
    const line = (text: string) => (text.endsWith('\n') ? text : text + '\n');
    return {
        stdout: (text) => {
            process.stdout.write(line(text));
        },
        info: (text) => {
            process.stderr.write(redact(line(text)));
        },
        error: (text) => {
            process.stderr.write(redact(line(text)));
        },
    };
}
