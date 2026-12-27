/**
 * Разбор argv (v5 §9). Команды: run/status/cost/doctor/version/help.
 * Флаги: -v/--verbose (трасса), --json (машинный вывод), -h/--help.
 */
export type TCliCommand = 'run' | 'status' | 'cost' | 'doctor' | 'version' | 'help';

export interface TCliArgs {
    command: TCliCommand;
    taskName?: string;
    verbose: boolean;
    json: boolean;
}

const USAGE = `flowdini — автономный рантайм для задач fd

использование:
  flowdini run <task>      один шаг задачи (по канону движка)
  flowdini status <task>   позиция задачи в каноне
  flowdini cost <task>     расход моделей по задаче
  flowdini doctor          проверка конфигурации
  flowdini version         версия
  flowdini help            эта справка

флаги:
  -v, --verbose            трасса команд в stderr
  --json                   машинный вывод (status/cost)
  -h, --help               справка
`;

export function parseArgs(argv: string[]): TCliArgs | { error: string } {
    let command: TCliCommand | undefined;
    let taskName: string | undefined;
    let verbose = false;
    let json = false;

    for (const a of argv) {
        if (a === '-v' || a === '--verbose') {
            verbose = true;
            continue;
        }
        if (a === '--json') {
            json = true;
            continue;
        }
        if (a === '-h' || a === '--help') {
            command = 'help';
            continue;
        }
        if (a.startsWith('-')) {
            return { error: `неизвестный флаг: ${a}\n\n${USAGE}` };
        }
        if (command === undefined) {
            if (a !== 'run' && a !== 'status' && a !== 'cost' && a !== 'doctor' && a !== 'version' && a !== 'help') {
                return { error: `неизвестная команда: ${a}\n\n${USAGE}` };
            }
            command = a;
            continue;
        }
        if (taskName === undefined) {
            taskName = a;
            continue;
        }
        return { error: `лишний аргумент: ${a}\n\n${USAGE}` };
    }

    if (command === undefined) command = 'help';
    if ((command === 'run' || command === 'status' || command === 'cost') && taskName === undefined) {
        return { error: `команда ${command} требует <task>\n\n${USAGE}` };
    }
    return { command, taskName, verbose, json };
}

export function usage(): string {
    return USAGE;
}
