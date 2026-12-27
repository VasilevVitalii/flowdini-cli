/**
 * Сценарий `run` (v5 §8): сборка контекста → один шаг движка → итог. Ошибка шага
 * выводится редактированной, код выхода 1.
 */
import type { TCliOutput } from '../cli/output.js';
import { bootstrap } from '../runner/bootstrap.js';
import { runStep } from '../runner/step.js';

export async function run(cwd: string, taskName: string, output: TCliOutput, verbose: boolean): Promise<number> {
    const b = await bootstrap(cwd, taskName, {
        verbose,
        log: (kind, detail) => output.command(kind, detail),
    });
    if (!b.ok) {
        output.error(b.error);
        return 1;
    }
    const res = await runStep(b.ctx);
    if (res.ok) {
        if (b.ctx.crashReason !== undefined) {
            output.error(b.ctx.redact(`crash: ${b.ctx.crashReason}`));
            return 1;
        }
        output.info(`готово: ${taskName}`);
        return 0;
    }
    output.error(b.ctx.redact(res.error));
    return 1;
}
