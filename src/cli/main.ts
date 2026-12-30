/**
 * Точка входа CLI (v5 §9): разбор argv → сценарий. Код выхода: 0 — ok, 1 — ошибка
 * выполнения, 2 — ошибка аргументов.
 */
import { doctor } from '../app/doctor.js';
import { run } from '../app/run.js';
import { parseArgs, usage } from './args.js';
import { makeOutput } from './output.js';

declare const __FLOWDINI_VERSION__: string | undefined;
const VERSION = typeof __FLOWDINI_VERSION__ !== 'undefined' ? __FLOWDINI_VERSION__ : 'dev';

export async function runCli(argv: string[], cwd: string): Promise<number> {
    const args = parseArgs(argv);
    if ('error' in args) {
        process.stderr.write(args.error);
        return 2;
    }
    const output = makeOutput({ redact: (t) => t });
    if (args.command === undefined) {
        output.stdout(usage());
        return 0;
    }
    switch (args.command) {
        case 'version':
            output.stdout(VERSION);
            return 0;
        case 'doctor':
            return doctor(cwd, output);
        case 'run':
            return run(cwd, args.taskName as string, output, args.trace);
    }
}
