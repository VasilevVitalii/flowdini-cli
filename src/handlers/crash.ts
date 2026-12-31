/**
 * Обработчик crash (v5 §4.9): прогон завершается штатно (контракт команды crash —
 * не исключение). Причина уходит в log-crash.txt каталога задачи через ctx.taskLog.
 */
import type { TStepCommandCrashArg, TStepCommandCrashRes } from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

export function crash(ctx: TRunContext, arg: TStepCommandCrashArg): TStepCommandCrashRes {
    ctx.crashReason = arg.reason;
    return {};
}
