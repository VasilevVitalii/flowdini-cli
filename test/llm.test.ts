import { describe, it, expect, vi, afterEach } from 'vitest';
import { chat, FdLlmError } from '../src/adapters/llm.js';

describe('chat', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('шлёт правильный запрос и возвращает сообщение', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ choices: [{ message: { role: 'assistant', content: 'hi' } }] }),
        });
        vi.stubGlobal('fetch', fetchMock);

        const res = await chat('https://x/v1', 'k', 'm', [{ role: 'user', content: 'yo' }]);
        expect(res.message.content).toBe('hi');
        expect(res.message.role).toBe('assistant');

        const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
        expect(url).toBe('https://x/v1/chat/completions');
        expect(init.headers.Authorization).toBe('Bearer k');
        expect(JSON.parse(init.body).model).toBe('m');
    });

    it('передаёт tools в body', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
        });
        vi.stubGlobal('fetch', fetchMock);

        await chat('https://x/v1', 'k', 'm', [], [{ name: 't', description: 'd', inputSchema: { type: 'object' } }]);
        const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
        const body = JSON.parse(init.body);
        expect(body.tools[0].function.name).toBe('t');
        expect(body.tools[0].function.parameters).toEqual({ type: 'object' });
    });

    it('не-200 → throw (ретраибл-статус)', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' }));
        try {
            await chat('https://x', 'k', 'm', []);
            expect.unreachable();
        } catch (e) {
            expect(e).toBeInstanceOf(FdLlmError);
            expect((e as FdLlmError).retryable).toBe(true);
            expect((e as Error).message).toContain('500');
        }
    });

    it('401 → non-retryable', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'unauthorized' }));
        try {
            await chat('https://x', 'k', 'm', []);
            expect.unreachable();
        } catch (e) {
            expect((e as FdLlmError).retryable).toBe(false);
        }
    });

    it('нет choices → throw', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ choices: [] }) }));
        await expect(chat('https://x', 'k', 'm', [])).rejects.toThrow(/choices/);
    });

    it('finish_reason=length → throw (ответ обрезан)', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ choices: [{ message: { role: 'assistant', content: 'частичный ответ' }, finish_reason: 'length' }] }),
        }));
        await expect(chat('https://x', 'k', 'm', [])).rejects.toThrow(/truncated/);
    });

    it('пустое тело без tool_calls → throw', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ choices: [{ message: { role: 'assistant', content: null } }] }),
        }));
        await expect(chat('https://x', 'k', 'm', [])).rejects.toThrow(/empty response body/);
    });

    it('ответ только с tool_calls (content null) — валиден', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }] } }],
            }),
        }));
        const res = await chat('https://x', 'k', 'm', []);
        expect(res.message.tool_calls).toHaveLength(1);
        expect(res.message.content).toBeNull();
    });

    it('tool_call с невалидным JSON аргументов → мусорный конверт (retryable)', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{bad' } }] } }],
            }),
        }));
        try {
            await chat('https://x', 'k', 'm', []);
            expect.unreachable();
        } catch (e) {
            expect((e as FdLlmError).retryable).toBe(true);
            expect((e as Error).message).toContain('not valid JSON');
        }
    });

    it('usage возвращается при наличии', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                choices: [{ message: { role: 'assistant', content: 'ok' } }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
        }));
        const res = await chat('https://x', 'k', 'm', []);
        expect(res.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5 });
    });
});
