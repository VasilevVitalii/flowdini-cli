/**
 * Обработчик llm (v5 §4.5, §6). Резолв модели роли → chat с автопереспросом
 * (Q9: до 3 попыток, только транспортные/ретраибл-статусы/мусорный конверт).
 * Каждый вызов фиксируется в price.csv.
 */
import { resolveModelForRole } from '../adapters/config.js';
import { chat, FdLlmError } from '../adapters/llm.js';
import type { TFdChatMessage, TFdUsage } from '../adapters/llm.js';
import { appendPriceRow, priceFilePath, priceRow } from '../adapters/price.js';
import type { TStepCommandLlmArg, TStepCommandLlmRes } from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [500, 1500];

/** Сколько сообщений уже показано в trace для каждой роли (дельта в следующих вызовах). */
const traceSeen = new WeakMap<TRunContext, Map<string, number>>();

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

/** Записать расход (success — с usage; error — фиксируем попытку, cost 0). */
function record(ctx: TRunContext, role: string, modelName: string, baseUrl: string, usage: TFdUsage | undefined, outcome: 'success' | 'error', tariffModel?: string): void {
    try {
        const row = priceRow(usage, modelName, baseUrl, role, ctx.taskName, ctx.now(), outcome, tariffModel);
        if (row === null) return;
        appendPriceRow(priceFilePath(ctx.taskPath), row);
    } catch {
        /* ошибка учёта не роняет прогон */
    }
}

export async function llmCall(ctx: TRunContext, arg: TStepCommandLlmArg): Promise<TStepCommandLlmRes> {
    const rm = resolveModelForRole(ctx.setting, arg.role);
    if ('error' in rm) return { error: rm.error };

    const messages: TFdChatMessage[] = arg.messages ?? [{ role: 'user', content: arg.prompt ?? '' }];

    ctx.taskLog.debug(`llm ${arg.role}`);

    // В trace — полный промт только при первом вызове роли; дальше только новые сообщения.
    const seen = traceSeen.get(ctx) ?? new Map<string, number>();
    traceSeen.set(ctx, seen);
    const prevCount = seen.get(arg.role) ?? 0;
    const delta = prevCount > 0 && messages.length >= prevCount ? messages.slice(prevCount) : messages;
    seen.set(arg.role, messages.length);

    ctx.taskLog.request(arg.role, JSON.stringify({ messages: delta, tools: arg.tools ?? null }, null, 2));

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const { message, usage } = await chat(rm.baseUrl, rm.apiKey, rm.vendorModel, messages, arg.tools);
            ctx.taskLog.response(arg.role, JSON.stringify({ content: message.content, tool_calls: message.tool_calls ?? null }, null, 2));
            record(ctx, arg.role, rm.name, rm.baseUrl, usage, 'success', rm.vendorModel);
            return { text: message.content ?? undefined, toolCalls: message.tool_calls };
        } catch (e) {
            const retryable = e instanceof FdLlmError && e.retryable;
            record(ctx, arg.role, rm.name, rm.baseUrl, e instanceof FdLlmError ? e.usage : undefined, 'error', rm.vendorModel);
            if (!retryable || attempt === MAX_ATTEMPTS) {
                return { error: ctx.redact(`E_LLM: ${asMessage(e)}`) };
            }
            await sleep(BACKOFF_MS[attempt - 1] ?? 1500);
        }
    }
    return { error: 'E_LLM: unreachable' };
}

function asMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}
