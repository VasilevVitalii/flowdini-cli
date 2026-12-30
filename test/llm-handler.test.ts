import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TRunContext } from '../src/runner/context.js';

vi.mock('../src/adapters/llm.js', () => {
    class FdLlmError extends Error {
        retryable: boolean;
        kind: string;
        status?: number;
        usage?: { prompt_tokens: number; completion_tokens: number };
        constructor(message: string, kind: string, retryable: boolean, status?: number, usage?: { prompt_tokens: number; completion_tokens: number }) {
            super(message);
            this.kind = kind;
            this.retryable = retryable;
            this.status = status;
            this.usage = usage;
        }
    }
    return { FdLlmError, chat: vi.fn() };
});

vi.mock('../src/adapters/config.js', () => ({
    resolveModelForRole: vi.fn(() => ({ name: 'm', baseUrl: 'https://x', apiKey: 'k', vendorModel: 'm' })),
}));

vi.mock('../src/adapters/price.js', () => ({
    appendPriceRow: vi.fn(),
    priceFilePath: () => '/tmp/x/price.csv',
    priceRow: vi.fn((_usage: unknown, ..._rest: unknown[]) => 'a;b;c;d;e;f;g;h'),
}));

import { chat, FdLlmError } from '../src/adapters/llm.js';
import { llmCall } from '../src/handlers/llm.js';
import { appendPriceRow, priceRow } from '../src/adapters/price.js';

const chatMock = chat as ReturnType<typeof vi.fn>;
const appendPriceRowMock = appendPriceRow as ReturnType<typeof vi.fn>;
const priceRowMock = priceRow as ReturnType<typeof vi.fn>;

function ctx(): TRunContext {
    return {
        taskName: 't',
        projectRoot: '/tmp/p',
        taskPath: '/tmp/p/tasks/t',
        knowledgeRoot: null,
        knowledgeScope: new Set(),
        setting: {} as TRunContext['setting'],
        secrets: { redact: (t: string) => t } as TRunContext['secrets'],
        taskLog: { debug: () => undefined, error: () => undefined, request: () => undefined, response: () => undefined } as TRunContext['taskLog'],
        redact: (t: string) => t,
        now: () => new Date(),
    };
}

const arg = { kind: 'llm' as const, role: 'AI.WRITER', messages: [{ role: 'user' as const, content: 'x' }] };

describe('llmCall', () => {
    beforeEach(() => {
        chatMock.mockReset();
        appendPriceRowMock.mockClear();
        priceRowMock.mockClear();
    });

    it('успех с первой попытки', async () => {
        chatMock.mockResolvedValueOnce({ message: { role: 'assistant', content: 'hi' }, usage: undefined });
        const r = await llmCall(ctx(), arg);
        expect(r).toEqual({ text: 'hi', toolCalls: undefined });
        expect(chatMock).toHaveBeenCalledTimes(1);
    });

    it('пишет полный промт и ответ в журнал трассы', async () => {
        const request = vi.fn();
        const response = vi.fn();
        const debug = vi.fn();
        const c = ctx();
        c.taskLog = { debug, error: () => undefined, request, response };
        chatMock.mockResolvedValueOnce({ message: { role: 'assistant', content: 'hi', tool_calls: undefined }, usage: undefined });
        await llmCall(c, arg);
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0][0]).toBe('AI.WRITER');
        expect(request.mock.calls[0][1]).toContain('"messages"');
        expect(response).toHaveBeenCalledTimes(1);
        expect(response.mock.calls[0][0]).toBe('AI.WRITER');
        expect(response.mock.calls[0][1]).toContain('"content"');
        expect(response.mock.calls[0][1]).toContain('"hi"');
        expect(debug).toHaveBeenCalledWith('llm AI.WRITER');
    });

    it('повторный вызов роли пишет только новые сообщения (дельта)', async () => {
        const request = vi.fn();
        const c = ctx();
        c.taskLog = { debug: () => undefined, error: () => undefined, request, response: () => undefined };
        chatMock.mockResolvedValue({ message: { role: 'assistant', content: 'ok' }, usage: undefined });

        const first = { kind: 'llm' as const, role: 'AI.WRITER', messages: [{ role: 'user' as const, content: 'one' }] };
        const second = {
            kind: 'llm' as const,
            role: 'AI.WRITER',
            messages: [
                { role: 'user' as const, content: 'one' },
                { role: 'assistant' as const, content: 'mid' },
                { role: 'user' as const, content: 'two' },
            ],
        };
        await llmCall(c, first);
        await llmCall(c, second);

        expect(request).toHaveBeenCalledTimes(2);
        // первый вызов — полный массив (1 сообщение)
        expect(request.mock.calls[0][1]).toContain('"one"');
        expect(request.mock.calls[0][1]).not.toContain('"two"');
        // второй вызов — только новые (2 сообщения), без повторения первого
        expect(request.mock.calls[1][1]).not.toContain('"one"');
        expect(request.mock.calls[1][1]).toContain('"mid"');
        expect(request.mock.calls[1][1]).toContain('"two"');
    });

    it('возвращает toolCalls', async () => {
        const toolCalls = [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }];
        chatMock.mockResolvedValueOnce({ message: { role: 'assistant', content: null, tool_calls: toolCalls }, usage: undefined });
        const r = await llmCall(ctx(), arg);
        expect(r).toEqual({ text: undefined, toolCalls });
    });

    it('ретраибл-ошибки → до 3 попыток', async () => {
        chatMock
            .mockRejectedValueOnce(new FdLlmError('timeout', 'transport', true))
            .mockRejectedValueOnce(new FdLlmError('429', 'http', true))
            .mockResolvedValueOnce({ message: { role: 'assistant', content: 'ok' }, usage: undefined });
        const r = await llmCall(ctx(), arg);
        expect(r).toEqual({ text: 'ok', toolCalls: undefined });
        expect(chatMock).toHaveBeenCalledTimes(3);
    });

    it('исчерпание попыток → error', async () => {
        chatMock.mockRejectedValue(new FdLlmError('timeout', 'transport', true));
        const r = await llmCall(ctx(), arg);
        expect(r.error).toBeDefined();
        expect(r.error).toContain('E_LLM');
        expect(chatMock).toHaveBeenCalledTimes(3);
    });

    it('неретраибл-ошибка → сразу error, одна попытка', async () => {
        chatMock.mockRejectedValueOnce(new FdLlmError('401', 'http', false));
        const r = await llmCall(ctx(), arg);
        expect(r.error).toContain('E_LLM');
        expect(chatMock).toHaveBeenCalledTimes(1);
    });

    it('успех → строка цены записывается в price.csv', async () => {
        chatMock.mockResolvedValueOnce({ message: { role: 'assistant', content: 'hi' }, usage: { prompt_tokens: 1, completion_tokens: 2 } });
        await llmCall(ctx(), arg);
        expect(priceRowMock).toHaveBeenCalledTimes(1);
        expect(appendPriceRowMock).toHaveBeenCalledTimes(1);
    });

    it('ошибка → каждая попытка фиксируется, usage ошибки доходит до учёта', async () => {
        const usage = { prompt_tokens: 7, completion_tokens: 3 };
        chatMock.mockRejectedValue(new FdLlmError('429', 'http', true, 429, usage));
        const r = await llmCall(ctx(), arg);
        expect(r.error).toContain('E_LLM');
        expect(priceRowMock).toHaveBeenCalledTimes(3);
        expect(priceRowMock.mock.calls[0][0]).toEqual(usage);
        expect(appendPriceRowMock).toHaveBeenCalledTimes(3);
    });
});
