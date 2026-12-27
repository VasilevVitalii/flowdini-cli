import { describe, it, expect } from 'vitest';
import { deepseekCostUsd, formatCost, formatPriceRow, priceRow, priceStamp } from '../src/adapters/price.js';

describe('formatCost', () => {
    it('цена без паддинга, хвостовые нули срезаны', () => {
        expect(formatCost(0.0003)).toBe('0.0003');
        expect(formatCost(28.5186)).toBe('28.5186');
        expect(formatCost(0.15)).toBe('0.15');
        expect(formatCost(12.22)).toBe('12.22');
        expect(formatCost(0)).toBe('0');
    });
});

describe('priceStamp', () => {
    it('локальное "YYYY-MM-DD HH:MI"', () => {
        expect(priceStamp(new Date(2026, 11, 13, 14, 5))).toBe('2026-12-13 14:05');
        expect(priceStamp(new Date(2026, 0, 2, 3, 4))).toBe('2026-01-02 03:04');
    });
});

describe('deepseekCostUsd', () => {
    const offPeak = new Date('2026-12-12T12:00:00Z'); // суббота — выходной, off-peak
    const peak = new Date('2026-12-14T02:00:00Z'); // понедельник 02:00 UTC — пик

    it('off-peak: miss × прайс', () => {
        const u = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, completion_tokens: 0 };
        expect(deepseekCostUsd(u, 'deepseek-v4-pro', offPeak)).toBeCloseTo(0.66, 5);
        expect(deepseekCostUsd(u, 'deepseek-flash', offPeak)).toBeCloseTo(0.15, 5);
    });

    it('peak: прайс ×2 у v4-pro', () => {
        const u = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, completion_tokens: 0 };
        expect(deepseekCostUsd(u, 'deepseek-v4-pro', peak)).toBeCloseTo(1.32, 5);
    });

    it('cache hit считается дешевле miss', () => {
        const u = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 0 };
        expect(deepseekCostUsd(u, 'deepseek-v4-pro', offPeak)).toBeCloseTo(0.022, 5);
    });
});

describe('priceRow', () => {
    const now = new Date('2026-12-12T12:00:00Z');

    it('DeepSeek — USD, стоимость из токенов', () => {
        const usage = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, completion_tokens: 0 };
        const row = priceRow(usage, 'deepseek-v4-pro', 'https://api.deepseek.com', 'AI.ANALYST', 'task', now, 'success');
        expect(row).not.toBeNull();
        expect(row!.currency).toBe('USD');
        expect(row!.cost).toBeCloseTo(0.66, 5);
        expect(row!.promptTokens).toBe(1_000_000);
        expect(row!.outcome).toBe('success');
    });

    it('RouterAI — RUR, готовая стоимость из usage.cost', () => {
        const row = priceRow({ cost: 123.4567 }, 'claude-sonnet', 'https://routerai.ru', 'AI.CODER.SENIOR', 'task', now, 'success');
        expect(row!.currency).toBe('RUR');
        expect(row!.cost).toBeCloseTo(123.4567, 4);
    });

    it('RouterAI без cost → null (не пишем)', () => {
        expect(priceRow({ prompt_tokens: 100 }, 'm', 'https://routerai.ru', 'AI.WRITER', 'task', now, 'success')).toBeNull();
    });

    it('error → строка попытки, cost 0, валюта пуста', () => {
        const row = priceRow(undefined, 'm', 'https://routerai.ru', 'AI.WRITER', 'task', now, 'error');
        expect(row).not.toBeNull();
        expect(row!.outcome).toBe('error');
        expect(row!.cost).toBe(0);
        expect(row!.currency).toBe('');
    });
});

describe('formatPriceRow', () => {
    it('9 полей через ;', () => {
        const row = {
            ts: '2026-12-12 12:00',
            task: 'task',
            role: 'AI.ANALYST',
            model: 'deepseek-v4-pro',
            promptTokens: 1000,
            completionTokens: 20,
            cost: 0.0007,
            currency: 'USD',
            outcome: 'success' as const,
        };
        expect(formatPriceRow(row)).toBe('2026-12-12 12:00;task;AI.ANALYST;deepseek-v4-pro;1000;20;0.0007;USD;success\n');
    });
});
