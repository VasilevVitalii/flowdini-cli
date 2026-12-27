/**
 * Точка входа CLI (v5 §9): разбор argv → сценарий. Код выхода: 0 — ok, 1 — ошибка
 * выполнения, 2 — ошибка аргументов.
 */
import { cost } from '../app/cost.js';
import { doctor } from '../app/doctor.js';
import { run } from '../app/run.js';
import { status } from '../app/status.js';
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
    const output = makeOutput({ verbose: args.verbose, redact: (t) => t });
    switch (args.command) {
        case 'help':
            output.stdout(usage());
            return 0;
        case 'version':
            output.stdout(VERSION);
            return 0;
        case 'doctor':
            return doctor(cwd, output);
        case 'run':
            return run(cwd, args.taskName as string, output, args.verbose);
        case 'status':
            return status(cwd, args.taskName as string, output, args.json);
        case 'cost':
            return cost(cwd, args.taskName as string, output, args.json);
    }
}
