import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deepseekCostUsd,
  priceStamp,
  formatCost,
  priceLine,
  makeRecorder,
} from '../src/price.js';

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
  // Суббота 12:00 UTC — выходной, off-peak.
  const offPeak = new Date('2026-12-12T12:00:00Z');
  // Понедельник 02:00 UTC — будни, пик (01:00–04:00).
  const peak = new Date('2026-12-14T02:00:00Z');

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
    const u = {
      prompt_tokens: 1_000_000,
      prompt_cache_hit_tokens: 1_000_000,
      completion_tokens: 0,
    };
    expect(deepseekCostUsd(u, 'deepseek-v4-pro', offPeak)).toBeCloseTo(0.022, 5);
  });
});

describe('priceLine', () => {
  const now = new Date('2026-12-12T12:00:00Z');

  it('DeepSeek — USD, стоимость из токенов', () => {
    const usage = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, completion_tokens: 0 };
    const line = priceLine(usage, 'deepseek-v4-pro', 'https://api.deepseek.com', 'AI.ANALYST', now);
    expect(line).toBe(`${priceStamp(now)};AI.ANALYST;0.66;USD;deepseek-v4-pro\n`);
  });

  it('RouterAI — RUR, готовая стоимость из usage.cost', () => {
    const line = priceLine({ cost: 123.4567 }, 'claude-sonnet', 'https://routerai.ru', 'AI.CODER.SENIOR', now);
    expect(line).toBe(`${priceStamp(now)};AI.CODER.SENIOR;123.4567;RUR;claude-sonnet\n`);
  });

  it('RouterAI без cost — null (не пишем)', () => {
    expect(priceLine({ prompt_tokens: 100 }, 'm', 'https://routerai.ru', 'AI.WRITER', now)).toBeNull();
  });
});

describe('makeRecorder', () => {
  it('пишет строку расхода в <taskDir>/price.csv', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-price-'));
    try {
      const rec = makeRecorder(dir, 'AI.CODER.JUNIOR', 'deepseek-flash');
      rec({ prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 0, completion_tokens: 0 }, 'deepseek-flash', 'https://api.deepseek.com');
      const txt = await readFile(join(dir, 'price.csv'), 'utf8');
      const first = txt.split('\n')[0];
      expect(first).toMatch(/;AI\.CODER\.JUNIOR;0\.15;USD;deepseek-flash$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ошибка записи не бросает, а уходит в onError', () => {
    const errors: string[] = [];
    const rec = makeRecorder('/nonexistent/fd-price', 'AI.WRITER', 'deepseek-flash', (m) => errors.push(m));
    expect(() =>
      rec({ prompt_tokens: 1 }, 'deepseek-v4-pro', 'https://api.deepseek.com'),
    ).not.toThrow();
    expect(errors.length).toBe(1);
  });
});
