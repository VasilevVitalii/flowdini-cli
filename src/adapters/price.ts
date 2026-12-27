/**
 * Учёт расхода моделей в `<root>/.flowdini/price.csv` (v5 §7). Разделитель `;`,
 * одна строка на HTTP-вызов: `ts;task;role;model;prompt_tokens;completion_tokens;cost;currency;outcome`.
 * Тарифы DeepSeek — константы (в fd.model.yaml поля цены нет; см. хвосты).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TFdUsage } from './llm.js';

export type TPriceOutcome = 'success' | 'error';

export interface TFdPriceRow {
    ts: string;
    task: string;
    role: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    cost: number;
    currency: string;
    outcome: TPriceOutcome;
}

// Цены DeepSeek (официальный API), USD за 1M токенов: (off-peak, peak).
const DEEPSEEK_PRICES: Record<string, { miss: [number, number]; hit: [number, number]; out: [number, number] }> = {
    'deepseek-v4-pro': { miss: [0.66, 1.32], hit: [0.022, 0.044], out: [1.98, 3.96] },
    'deepseek-flash': { miss: [0.15, 0.3], hit: [0.003, 0.006], out: [0.6, 1.2] },
};

function deepseekPricesFor(model: string): { miss: [number, number]; hit: [number, number]; out: [number, number] } {
    return (model || '').includes('flash') ? DEEPSEEK_PRICES['deepseek-flash'] : DEEPSEEK_PRICES['deepseek-v4-pro'];
}

function isPeak(dt: Date): boolean {
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) return false;
    const h = dt.getUTCHours() + dt.getUTCMinutes() / 60;
    return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export function deepseekCostUsd(usage: TFdUsage | undefined, model: string, now: Date = new Date()): number {
    const u = usage ?? {};
    const p = deepseekPricesFor(model);
    let miss = u.prompt_cache_miss_tokens;
    if (miss === undefined) miss = (u.prompt_tokens ?? 0) - (u.prompt_cache_hit_tokens ?? 0);
    const hit = u.prompt_cache_hit_tokens ?? 0;
    const out = u.completion_tokens ?? 0;
    const i = isPeak(now) ? 1 : 0;
    return (miss * p.miss[i] + hit * p.hit[i] + out * p.out[i]) / 1_000_000;
}

function isDeepSeek(baseUrl: string): boolean {
    return (baseUrl || '').toLowerCase().includes('deepseek.com');
}

export function priceStamp(dt: Date): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

/** Цена без паддинга: `0.15` / `12.22` / `0.0003`. */
export function formatCost(cost: number): string {
    let s = cost.toFixed(4);
    s = s.replace(/\.?0+$/, '');
    return s === '' ? '0' : s;
}

/**
 * Строка расхода для одного вызова, либо null, если писать нечего.
 * success: DeepSeek — по токенам (USD), иначе — готовый usage.cost (RUR).
 * Неизвестный провайдер без usage.cost → null (не пишем).
 * error: фиксируем факт попытки (токены — если были, cost 0).
 */
export function priceRow(
    usage: TFdUsage | undefined,
    model: string,
    baseUrl: string,
    role: string,
    task: string,
    now: Date,
    outcome: TPriceOutcome,
): TFdPriceRow | null {
    const u = usage ?? {};
    const promptTokens = u.prompt_tokens ?? 0;
    const completionTokens = u.completion_tokens ?? 0;
    const ts = priceStamp(now);
    if (outcome === 'success') {
        if (isDeepSeek(baseUrl)) {
            return { ts, task, role, model, promptTokens, completionTokens, cost: deepseekCostUsd(u, model, now), currency: 'USD', outcome };
        }
        const cost = u.cost;
        if (cost === undefined || cost === null) return null;
        return { ts, task, role, model, promptTokens, completionTokens, cost, currency: 'RUR', outcome };
    }
    return { ts, task, role, model, promptTokens, completionTokens, cost: 0, currency: '', outcome };
}

export function formatPriceRow(r: TFdPriceRow): string {
    return `${r.ts};${r.task};${r.role};${r.model};${r.promptTokens};${r.completionTokens};${formatCost(r.cost)};${r.currency};${r.outcome}\n`;
}

/** Путь файла учёта: `<root>/.flowdini/price.csv`. */
export function priceFilePath(root: string): string {
    return join(root, '.flowdini', 'price.csv');
}

/** Дописать строку (append). Бросает на ошибке ввода-вывода — ловится обработчиком. */
export function appendPriceRow(file: string, row: TFdPriceRow): void {
    mkdirSync(join(file, '..'), { recursive: true });
    appendFileSync(file, formatPriceRow(row), { encoding: 'utf8', flag: 'a' });
}
