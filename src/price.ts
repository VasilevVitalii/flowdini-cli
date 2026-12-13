// Учёт расхода моделей в price.csv (по задачам: <taskDir>/price.csv), по образцу
// gi-mssql (`.ai/scripts/price.py`). Один вызов LLM = одна строка.
//
// Формат строки CSV: "X1;X2;X3;X4;X5"
//   X1 — дата "YYYY-MM-DD HH:MI" (локальное время);
//   X2 — роль-исполнитель (кто потратил): "AI.WRITER" / "AI.ANALYST" / "AI.CODER.JUNIOR|SENIOR" / "AI.REVIEWER";
//   X3 — цена без паддинга: `0.15` / `12.22` / `0.0003` (округление до 4 знаков, хвостовые нули срезаны);
//   X4 — валюта: "USD" (DeepSeek) / "RUR" (RouterAI);
//   X5 — НАШЕ имя модели (ключ fd.model.yaml): "deepseek-flash", "claude-sonnet".
//
// Провайдер определяется по base-url: api.deepseek.com → DeepSeek (цена из токенов,
// USD, с учётом cache hit/miss и off-peak/peak), иначе (routerai.ru) → RouterAI
// (готовый usage.cost в ₽). Неизвестный провайдер без usage.cost — не пишем.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TFdUsage } from './llm.js';

// Цены DeepSeek (официальный API), USD за 1M токенов, кортежи (off-peak, peak).
const DEEPSEEK_PRICES: Record<
  string,
  { miss: [number, number]; hit: [number, number]; out: [number, number] }
> = {
  'deepseek-v4-pro': { miss: [0.66, 1.32], hit: [0.022, 0.044], out: [1.98, 3.96] },
  'deepseek-flash': { miss: [0.15, 0.3], hit: [0.003, 0.006], out: [0.6, 1.2] },
};

function deepseekPricesFor(model: string): {
  miss: [number, number];
  hit: [number, number];
  out: [number, number];
} {
  return (model || '').includes('flash')
    ? DEEPSEEK_PRICES['deepseek-flash']
    : DEEPSEEK_PRICES['deepseek-v4-pro'];
}

/** Пик DeepSeek: будни 01:00–04:00 и 06:00–10:00 UTC (×2). */
function isPeak(dt: Date): boolean {
  const day = dt.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = dt.getUTCHours() + dt.getUTCMinutes() / 60;
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

/** Расход DeepSeek в USD: токены × прайс (cache hit/miss, off-peak/peak). */
export function deepseekCostUsd(
  usage: TFdUsage | undefined,
  model: string,
  now: Date = new Date(),
): number {
  const u = usage ?? {};
  const p = deepseekPricesFor(model);
  let miss = u.prompt_cache_miss_tokens;
  if (miss === undefined) {
    miss = (u.prompt_tokens ?? 0) - (u.prompt_cache_hit_tokens ?? 0);
  }
  const hit = u.prompt_cache_hit_tokens ?? 0;
  const out = u.completion_tokens ?? 0;
  const i = isPeak(now) ? 1 : 0;
  return (miss * p.miss[i] + hit * p.hit[i] + out * p.out[i]) / 1_000_000;
}

/** "2026-12-13 14:05" — локальное время, как в gi-mssql (`%Y-%m-%d %H:%M`). */
export function priceStamp(dt: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

/** Цена без паддинга: `0.15` / `12.22` / `0.0003` (округление до 4 знаков, хвостовые нули срезаны). */
export function formatCost(cost: number): string {
  let s = cost.toFixed(4);
  s = s.replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}

/** Строка для price.csv, либо `null`, если записывать нечего (RouterAI без cost). */
export function priceLine(
  usage: TFdUsage | undefined,
  model: string,
  baseUrl: string,
  role: string,
  now: Date = new Date(),
): string | null {
  const name = model || '';
  if ((baseUrl || '').toLowerCase().includes('deepseek.com')) {
    return `${priceStamp(now)};${role};${formatCost(deepseekCostUsd(usage, name, now))};USD;${name}\n`;
  }
  const cost = (usage ?? {}).cost;
  if (cost === undefined || cost === null) return null;
  return `${priceStamp(now)};${role};${formatCost(cost)};RUR;${name}\n`;
}

/** Дописать строку расхода в `<taskDir>/price.csv` (throw на ошибке ввода-вывода). */
export function recordCall(
  taskDir: string,
  usage: TFdUsage | undefined,
  model: string,
  baseUrl: string,
  role: string,
): void {
  const line = priceLine(usage, model, baseUrl, role);
  if (line === null) return;
  appendFileSync(join(taskDir, 'price.csv'), line, 'utf8');
}

/** Колбэк для `chat()`/`runRole()`: пишет расход и не роняет прогон (ошибки — в onError). */
export type TPriceRecorder = (
  usage: TFdUsage | undefined,
  model: string,
  baseUrl: string,
) => void;

export function makeRecorder(
  taskDir: string,
  role: string,
  model: string,
  onError?: (msg: string) => void,
): TPriceRecorder {
  return (usage, _vendorModel, baseUrl) => {
    try {
      recordCall(taskDir, usage, model, baseUrl, role);
    } catch (e) {
      onError?.((e as Error).message);
    }
  };
}
