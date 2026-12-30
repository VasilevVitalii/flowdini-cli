/**
 * Сценарий `run` (v5 §8): сборка контекста → один шаг движка → итог. Ошибка шага
 * выводится редактированной, код выхода 1. В журнал задачи пишутся информативные
 * события (файловые операции, вызовы LLM), а не строки «старт/стоп».
 */
import type { TCliOutput } from '../cli/output.js';
import { bootstrap } from '../runner/bootstrap.js';
import { runStep } from '../runner/step.js';

export async function run(cwd: string, taskName: string, output: TCliOutput, trace = false): Promise<number> {
    const b = await bootstrap(cwd, taskName, trace);
    if (!b.ok) {
        output.error(b.error);
        return 1;
    }
    const res = await runStep(b.ctx);
    if (res.ok) {
        if (b.ctx.crashReason !== undefined) {
            b.ctx.taskLog.error(`crash: ${b.ctx.crashReason}`);
            output.error(b.ctx.redact(`crash: ${b.ctx.crashReason}`));
            return 1;
        }
        output.info(`done: ${taskName}`);
        return 0;
    }
    b.ctx.taskLog.error(res.error);
    output.error(b.ctx.redact(res.error));
    return 1;
}
