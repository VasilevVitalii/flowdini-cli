/**
 * Журнал аварий `<root>/.flowdini/crash.log` (v5 §4.9). Одна TSV-строка на событие:
 * `<ISO8601>\t<reason>\n`. Причина редактируется реестром секретов до записи.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TRedact } from './redact.js';

/** Путь журнала аварий: `<root>/.flowdini/crash.log`. */
export function crashLogPath(root: string): string {
    return join(root, '.flowdini', 'crash.log');
}

/** Дописать событие аварии. Никогда не бросает (best-effort, вне гейтов). */
export function appendCrash(root: string, reason: string, redact: TRedact): void {
    try {
        const file = crashLogPath(root);
        mkdirSync(join(file, '..'), { recursive: true });
        const esc = redact(reason).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
        const row = `${new Date().toISOString()}\t${esc}\n`;
        appendFileSync(file, row, { encoding: 'utf8', flag: 'a' });
    } catch {
        /* журнал аварий не должен ронять прогон */
    }
}
