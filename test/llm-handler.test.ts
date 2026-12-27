import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TRunContext } from '../src/runner/context.js';

vi.mock('../src/adapters/llm.js', () => {
    class FdLlmError extends Error {
        retryable: boolean;
        kind: string;
        constructor(message: string, kind: string, retryable: boolean) {
            super(message);
            this.kind = kind;
            this.retryable = retryable;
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
    priceRow: () => null,
}));

import { chat, FdLlmError } from '../src/adapters/llm.js';
import { llmCall } from '../src/handlers/llm.js';

const chatMock = chat as ReturnType<typeof vi.fn>;

function ctx(): TRunContext {
    return {
        taskName: 't',
        projectRoot: '/tmp/p',
        taskPath: '/tmp/p/tasks/t',
        knowledgeRoot: null,
        knowledgeScope: new Set(),
        setting: {} as TRunContext['setting'],
        secrets: { redact: (t: string) => t } as TRunContext['secrets'],
        verbose: false,
        log: () => undefined,
        redact: (t: string) => t,
        now: () => new Date(),
    };
}

const arg = { kind: 'llm' as const, role: 'AI.WRITER', messages: [{ role: 'user' as const, content: 'x' }] };

describe('llmCall', () => {
    beforeEach(() => {
        chatMock.mockReset();
    });

    it('успех с первой попытки', async () => {
        chatMock.mockResolvedValueOnce({ message: { role: 'assistant', content: 'hi' }, usage: undefined });
        const r = await llmCall(ctx(), arg);
        expect(r).toEqual({ text: 'hi', toolCalls: undefined });
        expect(chatMock).toHaveBeenCalledTimes(1);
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
});
