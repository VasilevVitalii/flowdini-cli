/**
 * OpenAI-совместимый LLM-клиент (chat/completions). Без SDK — fetch.
 * Классифицирует сбои для автопереспроса (v5 §6.2): транспортные, ретраибл-статусы
 * и «мусорный конверт» — retryable; валидный HTTP с бизнес-ошибкой (401/404/…),
 * неверная роль и т.п. — нет. Внутренний таймаут — AbortSignal.timeout (не передаётся
 * движком; Q8 — про отсутствие внешнего signal в контракте команд).
 */
import { redactPatterns } from './redact.js';

export interface TFdToolCall {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
}

export interface TFdChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | null;
    tool_calls?: TFdToolCall[];
    tool_call_id?: string;
}

export interface TFdTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}

export interface TFdUsage {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    cost?: number;
}

/** Классификация сбоя вызова: что можно переспросить, а что — финальная ошибка. */
export type TFdLlmErrorKind = 'transport' | 'http' | 'garbage';

export class FdLlmError extends Error {
    readonly retryable: boolean;
    readonly kind: TFdLlmErrorKind;
    readonly status?: number;

    constructor(message: string, kind: TFdLlmErrorKind, retryable: boolean, status?: number, usage?: TFdUsage) {
        super(message);
        this.name = 'FdLlmError';
        this.kind = kind;
        this.retryable = retryable;
        this.status = status;
        this.usage = usage;
    }

    readonly usage?: TFdUsage;
}

export interface TFdChatResult {
    message: TFdChatMessage;
    usage?: TFdUsage;
}

const RETRYABLE_STATUS = new Set([408, 425, 429]);

function isRetryableStatus(s: number): boolean {
    return RETRYABLE_STATUS.has(s) || s >= 500;
}

/** Проверка аргументов tool_call: строка + валидный JSON (мусорный конверт — иначе). */
function validateToolCalls(raw: unknown): TFdToolCall[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new FdLlmError('LLM: tool_calls is not an array', 'garbage', true);
    const out: TFdToolCall[] = [];
    const seen = new Set<string>();
    for (const el of raw) {
        const tc = el as { id?: unknown; type?: unknown; function?: unknown } | null;
        if (tc === null || typeof tc !== 'object') {
            throw new FdLlmError('LLM: tool_calls element is not an object', 'garbage', true);
        }
        if (typeof tc.id !== 'string' || tc.id === '') {
            throw new FdLlmError('LLM: tool_call without id', 'garbage', true);
        }
        if (seen.has(tc.id)) {
            throw new FdLlmError('LLM: duplicate tool_call id', 'garbage', true);
        }
        seen.add(tc.id);
        if (tc.type !== undefined && tc.type !== 'function') {
            throw new FdLlmError('LLM: tool_call.type is not function', 'garbage', true);
        }
        const fn = tc.function as { name?: unknown; arguments?: unknown } | null;
        if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string' || fn.name === '') {
            throw new FdLlmError('LLM: tool_call without function.name', 'garbage', true);
        }
        if (typeof fn.arguments !== 'string') {
            throw new FdLlmError('LLM: tool_call arguments is not a string', 'garbage', true);
        }
        const args = fn.arguments.trim() === '' ? '{}' : fn.arguments;
        let parsed: unknown;
        try {
            parsed = JSON.parse(args);
        } catch {
            throw new FdLlmError('LLM: tool_call arguments is not valid JSON', 'garbage', true);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new FdLlmError('LLM: tool_call arguments is not a JSON object', 'garbage', true);
        }
        out.push({ id: tc.id, type: 'function', function: { name: fn.name, arguments: args } });
    }
    return out;
}

function toFinite(v: unknown, integer: boolean): number | undefined {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
    return integer ? Math.floor(v) : v;
}

/** Нормализация usage из ненадёжного envelope: только конечные числа, счётчики — целые. */
function normalizeUsage(raw: unknown): TFdUsage | undefined {
    if (raw === null || typeof raw !== 'object') return undefined;
    const u = raw as Record<string, unknown>;
    const out: TFdUsage = {};
    const pt = toFinite(u.prompt_tokens, true); if (pt !== undefined) out.prompt_tokens = pt;
    const ct = toFinite(u.completion_tokens, true); if (ct !== undefined) out.completion_tokens = ct;
    const hit = toFinite(u.prompt_cache_hit_tokens, true); if (hit !== undefined) out.prompt_cache_hit_tokens = hit;
    const miss = toFinite(u.prompt_cache_miss_tokens, true); if (miss !== undefined) out.prompt_cache_miss_tokens = miss;
    const cost = toFinite(u.cost, false); if (cost !== undefined) out.cost = cost;
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Один HTTP-вызов chat/completions. Бросает FdLlmError (retryable или нет).
 * Возвращает сообщение и usage (для учёта цены). Никогда не бросает на пустом
 * usage — учёт ведётся до валидации конверта (вызов уже оплачен).
 */
export async function chat(
    baseUrl: string,
    apiKey: string,
    model: string,
    messages: TFdChatMessage[],
    tools?: TFdTool[],
    timeoutMs = 180_000,
): Promise<TFdChatResult> {
    const body: Record<string, unknown> = { model, messages };
    if (tools !== undefined && tools.length > 0) {
        body.tools = tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
        }));
    }

    let res: Response;
    try {
        res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (e) {
        throw new FdLlmError(`LLM transport: ${e instanceof Error ? e.message : String(e)}`, 'transport', true);
    }

    if (!res.ok) {
        // Тело ответа не печатаем: оно не редактируется и может содержать фрагменты ключей.
        const retryable = isRetryableStatus(res.status);
        throw new FdLlmError(`LLM ${res.status}`, 'http', retryable, res.status);
    }

    let data: unknown;
    try {
        data = await res.json();
    } catch (e) {
        if (e instanceof SyntaxError) {
            throw new FdLlmError('LLM: response body is not valid JSON', 'garbage', true);
        }
        throw new FdLlmError(`LLM transport: body read failed (${e instanceof Error ? e.message : String(e)})`, 'transport', true);
    }
    const envelope = data as { choices?: unknown; usage?: unknown; error?: unknown } | null;
    const usage = normalizeUsage(envelope === null || typeof envelope !== 'object' ? undefined : envelope.usage);
    if (envelope !== null && typeof envelope === 'object' && envelope.error !== undefined && envelope.error !== null) {
        const eo = envelope.error as { message?: unknown; code?: unknown; status?: unknown };
        const msg = typeof eo.message === 'string' ? eo.message : JSON.stringify(envelope.error);
        const code = eo.code ?? eo.status;
        let retryable = false;
        if (typeof code === 'number') {
            retryable = isRetryableStatus(code);
        } else if (typeof code === 'string') {
            const s = code.toLowerCase();
            retryable = s.includes('rate') || s.includes('server') || s.includes('overload') || s.includes('timeout') || s.includes('busy') || s.includes('capacity');
        }
        throw new FdLlmError(`LLM: ${redactPatterns(msg)}`, 'http', retryable, typeof code === 'number' ? code : res.status, usage);
    }
    if (envelope === null || typeof envelope !== 'object' || envelope.choices === undefined) {
        throw new FdLlmError('LLM: empty response (no choices)', 'garbage', true, undefined, usage);
    }
    if (!Array.isArray(envelope.choices) || envelope.choices.length === 0) {
        throw new FdLlmError('LLM: empty response (no choices)', 'garbage', true, undefined, usage);
    }
    const choice = envelope.choices[0] as { message?: unknown; finish_reason?: string | null } | null;
    if (choice === null || typeof choice !== 'object' || choice.message === null || typeof choice.message !== 'object') {
        throw new FdLlmError('LLM: empty response (no message)', 'garbage', true, undefined, usage);
    }
    if (choice.finish_reason === 'length') {
        throw new FdLlmError('LLM: response truncated by provider (finish_reason=length)', 'garbage', true, undefined, usage);
    }
    if (choice.finish_reason === 'insufficient_system_resource') {
        // Временный сбой провайдера (прерванная генерация) — переспрашиваем.
        throw new FdLlmError('LLM: provider interrupted (insufficient_system_resource)', 'garbage', true, undefined, usage);
    }
    if (choice.finish_reason === 'content_filter') {
        // Контент заблокирован провайдером — переспрос не поможет.
        throw new FdLlmError('LLM: content filtered by provider', 'garbage', false, undefined, usage);
    }
    const msg = choice.message as { role?: unknown; content?: unknown; tool_calls?: unknown };
    if (msg.role !== undefined && msg.role !== 'assistant') {
        throw new FdLlmError(`LLM: unknown response role: "${String(msg.role)}"`, 'garbage', true, undefined, usage);
    }
    const rawContent = msg.content;
    if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
        throw new FdLlmError('LLM: response content is not a string', 'garbage', true, undefined, usage);
    }
    const content = rawContent ?? null;
    let toolCalls: TFdToolCall[];
    try {
        toolCalls = validateToolCalls(msg.tool_calls);
    } catch (e) {
        if (e instanceof FdLlmError) throw new FdLlmError(e.message, e.kind, e.retryable, e.status, usage);
        throw e;
    }
    const hasToolCalls = toolCalls.length > 0;
    if (hasToolCalls && (tools === undefined || tools.length === 0)) {
        throw new FdLlmError('LLM: response has tool_calls but no tools were offered', 'garbage', true, undefined, usage);
    }
    if (hasToolCalls) {
        const offered = new Set((tools ?? []).map((t) => t.name));
        for (const tc of toolCalls) {
            if (!offered.has(tc.function.name)) {
                throw new FdLlmError(`LLM: tool_call for unknown tool "${tc.function.name}"`, 'garbage', true, undefined, usage);
            }
        }
    }
    if (!hasToolCalls && (content === null || content.trim() === '')) {
        throw new FdLlmError('LLM: empty response body (no content and no tool_calls)', 'garbage', true, undefined, usage);
    }

    return {
        message: { role: 'assistant', content, tool_calls: hasToolCalls ? toolCalls : undefined },
        usage,
    };
}
