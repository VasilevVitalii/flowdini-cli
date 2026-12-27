/**
 * Один запуск = один шаг (Q1): собрать вход, исполнить шаг движка, закрыть ресурсы.
 */
import { fdStep } from '../adapters/engine-step.js';
import type { TResult } from '../adapters/engine-step.js';
import type { TRunContext } from './context.js';
import { makeExecutor } from './executor.js';
import { buildParam } from './param.js';

export async function runStep(ctx: TRunContext): Promise<TResult<undefined>> {
    const param = await buildParam(ctx);
    const { command, close } = makeExecutor(ctx);
    try {
        return await fdStep(command, param);
    } finally {
        await close();
    }
}
