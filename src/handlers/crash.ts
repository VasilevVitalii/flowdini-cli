/**
 * Обработчик crash (v5 §4.9): фиксирует событие в `<root>/.flowdini/crash.log`,
 * прогон завершается штатно (контракт команды crash — не исключение).
 */
import { appendCrash } from '../adapters/crash.js';
import type { TStepCommandCrashArg, TStepCommandCrashRes } from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

export function crash(ctx: TRunContext, arg: TStepCommandCrashArg): TStepCommandCrashRes {
    appendCrash(ctx.projectRoot, arg.reason, ctx.redact);
    ctx.crashReason = arg.reason;
    return {};
}
