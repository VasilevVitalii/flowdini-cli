/**
 * Один запуск = один шаг (Q1): собрать вход, исполнить шаг движка, закрыть ресурсы.
 */
import { fdStep } from '../adapters/engine-step.js';
import type { TResult, TStepParam } from '../adapters/engine-step.js';
import type { TRunContext } from './context.js';
import { makeExecutor } from './executor.js';
import { buildParam } from './param.js';

export async function runStep(ctx: TRunContext): Promise<TResult<undefined>> {
    let param: TStepParam;
    try {
        param = await buildParam(ctx);
    } catch (e) {
        return { ok: false, error: ctx.redact(`E_TASK_READ: ${e instanceof Error ? e.message : String(e)}`) };
    }
    const { command, close } = makeExecutor(ctx);
    try {
        return await fdStep(command, param);
    } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return { ok: false, error: ctx.redact(`E_STEP: ${reason}`) };
    } finally {
        await close();
    }
}
