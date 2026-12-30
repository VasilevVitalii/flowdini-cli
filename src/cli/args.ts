/**
 * Разбор argv (v5 §9). Команды: run/doctor/version. Запуск без команды — справка.
 * Флаг `--trace` — только для `run`: включает журнал log-trace.txt.
 */
export type TCliCommand = 'run' | 'doctor' | 'version';

export interface TCliArgs {
    command: TCliCommand | undefined;
    taskName?: string;
    trace: boolean;
}

const USAGE = `flowdini — standalone runtime for fd tasks

usage:
  flowdini run <task> [--trace]   one step of a task (engine canon)
  flowdini doctor                 check configuration
  flowdini version                version
`;

export function parseArgs(argv: string[]): TCliArgs | { error: string } {
    let command: TCliCommand | undefined;
    let taskName: string | undefined;
    let trace = false;

    for (const a of argv) {
        if (a === '--trace') {
            trace = true;
            continue;
        }
        if (a.startsWith('-')) {
            return { error: `unknown flag: ${a}\n\n${USAGE}` };
        }
        if (command === undefined) {
            if (a !== 'run' && a !== 'doctor' && a !== 'version') {
                return { error: `unknown command: ${a}\n\n${USAGE}` };
            }
            command = a;
            continue;
        }
        if (taskName === undefined) {
            taskName = a;
            continue;
        }
        return { error: `unexpected argument: ${a}\n\n${USAGE}` };
    }

    if (command === 'run' && taskName === undefined) {
        return { error: `command ${command} requires <task>\n\n${USAGE}` };
    }
    if (trace && command !== 'run') {
        return { error: `--trace is only valid for "run"\n\n${USAGE}` };
    }
    return { command, taskName, trace };
}

export function usage(): string {
    return USAGE;
}
