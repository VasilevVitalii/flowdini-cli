/**
 * Вывод CLI (v5 §9): данные — stdout, логи/ошибки — stderr. Трасса команд — stderr
 * при verbose. Редакция секретов применяется к логам/ошибкам.
 */
import type { TRedact } from '../adapters/redact.js';

export interface TCliOutput {
    /** Данные (stdout) — не логи. */
    stdout(text: string): void;
    /** Логи/ошибки (stderr), редактируются. */
    stderr(text: string): void;
    /** Трасса команды (stderr, только при verbose). */
    command(kind: string, detail: string): void;
    /** Инфо-строка (stderr). */
    info(text: string): void;
    /** Ошибка (stderr). */
    error(text: string): void;
}

export function makeOutput(opts: { verbose: boolean; redact: TRedact }): TCliOutput {
    const { verbose, redact } = opts;
    return {
        stdout: (text) => {
            process.stdout.write(text.endsWith('\n') ? text : text + '\n');
        },
        stderr: (text) => {
            process.stderr.write(redact(text.endsWith('\n') ? text : text + '\n'));
        },
        command: (kind, detail) => {
            if (verbose) process.stderr.write(redact(`  ${kind} ${detail}\n`));
        },
        info: (text) => {
            process.stderr.write(redact(text.endsWith('\n') ? text : text + '\n'));
        },
        error: (text) => {
            process.stderr.write(redact(text.endsWith('\n') ? text : text + '\n'));
        },
    };
}
