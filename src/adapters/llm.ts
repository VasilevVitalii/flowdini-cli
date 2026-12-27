/**
 * OpenAI-совместимый LLM-клиент (chat/completions). Без SDK — fetch.
 * Классифицирует сбои для автопереспроса (v5 §6.2): транспортные, ретраибл-статусы
 * и «мусорный конверт» — retryable; валидный HTTP с бизнес-ошибкой (401/404/…),
 * неверная роль и т.п. — нет. Внутренний таймаут — AbortSignal.timeout (не передаётся
 * движком; Q8 — про отсутствие внешнего signal в контракте команд).
 */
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

    constructor(message: string, kind: TFdLlmErrorKind, retryable: boolean, status?: number) {
        super(message);
        this.name = 'FdLlmError';
        this.kind = kind;
        this.retryable = retryable;
        this.status = status;
    }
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
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new FdLlmError('LLM: tool_calls is not an array', 'garbage', true);
    const out: TFdToolCall[] = [];
    for (const el of raw) {
        const tc = el as { id?: unknown; type?: unknown; function?: unknown } | null;
        if (tc === null || typeof tc !== 'object') {
            throw new FdLlmError('LLM: tool_calls element is not an object', 'garbage', true);
        }
        if (typeof tc.id !== 'string' || tc.id === '') {
            throw new FdLlmError('LLM: tool_call without id', 'garbage', true);
        }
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
        try {
            JSON.parse(fn.arguments);
        } catch {
            throw new FdLlmError('LLM: tool_call arguments is not valid JSON', 'garbage', true);
        }
        out.push({ id: tc.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
    }
    return out;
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
        const text = await res.text().catch(() => '');
        const retryable = isRetryableStatus(res.status);
        throw new FdLlmError(`LLM ${res.status}: ${text.slice(0, 500)}`, 'http', retryable, res.status);
    }

    let data: {
        choices?: { message?: { role?: string; content?: string | null; tool_calls?: unknown }; finish_reason?: string | null }[];
        usage?: TFdUsage;
    };
    try {
        data = (await res.json()) as typeof data;
    } catch {
        throw new FdLlmError('LLM: response body is not valid JSON', 'garbage', true);
    }

    const choice = data.choices?.[0];
    if (choice === undefined) throw new FdLlmError('LLM: empty response (no choices)', 'garbage', true);
    const msg = choice.message;
    if (msg === undefined) throw new FdLlmError('LLM: empty response (no message)', 'garbage', true);

    if (choice.finish_reason === 'length') {
        throw new FdLlmError('LLM: response truncated by provider (finish_reason=length)', 'garbage', true);
    }
    if (msg.role !== undefined && msg.role !== 'assistant') {
        throw new FdLlmError(`LLM: unknown response role: "${msg.role}"`, 'garbage', true);
    }
    const rawContent = msg.content;
    if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
        throw new FdLlmError('LLM: response content is not a string', 'garbage', true);
    }
    const content = rawContent ?? null;
    const toolCalls = validateToolCalls(msg.tool_calls);
    const hasToolCalls = toolCalls.length > 0;
    if (!hasToolCalls && (content === null || content.trim() === '')) {
        throw new FdLlmError('LLM: empty response body (no content and no tool_calls)', 'garbage', true);
    }

    return {
        message: { role: 'assistant', content, tool_calls: hasToolCalls ? toolCalls : undefined },
        usage: data.usage,
    };
}
