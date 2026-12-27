/**
 * Реестр секретов и редакция вывода (v5 §6.5). Секреты лежат прямо в конфигах
 * (Q7); регистрация — синтаксический скан текстов конфигов до их разбора, чтобы
 * ошибка парсера не вывела значение. Редakция применяется на границах вывода:
 * stdout/stderr, crash.log, price.csv, сообщения об ошибках, стеки -vv.
 */
import type { TResult } from '../ports/engine-contract.js';

/** Ключи, чьи скалярные значения считаются секретами при скане текстов конфигов. */
const SECRET_KEY_RE = /\b(api-key|apiKey|apikey|api_key|password|dsn|token|secret|authorization)\s*:\s*("[^"]*"|'[^']*'|[^,}\s]+)/g;

/** Пустое значение — не секрет (заглушка `<...>`, `env:`, `file:`). */
function isEmpty(v: string): boolean {
    return v.trim() === '' || v.trim().startsWith('<') || v.includes('${');
}

/** Собрать значения секретов по строкам текста конфига (best-effort, до разбора). */
export function scanSecrets(text: string, out: Set<string>): void {
    for (const m of text.matchAll(SECRET_KEY_RE)) {
        let value = m[2];
        if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1, -1);
        if (!isEmpty(value) && value.length >= 4) out.add(value);
    }
}

/** Редакция по синтаксическому паттерну (без точного реестра) — для верхнего catch, где registry недоступен. */
export function redactPatterns(text: string): string {
    const vals = new Set<string>();
    scanSecrets(text, vals);
    const sorted = [...vals].sort((a, b) => b.length - a.length);
    let out = text;
    for (const v of sorted) {
        out = out.split(v).join('[REDACTED]');
    }
    return out;
}

export class SecretRegistry {
    private readonly values = new Set<string>();

    /** Добавить точное значение секрета (из разобранного конфига; без эвристики заглушек). */
    addValue(value: string): void {
        if (value.length > 0) this.values.add(value);
    }

    /** Зарегистрировать секреты из сырых текстов конфигов (до разбора). */
    addFromTexts(texts: string[]): void {
        for (const t of texts) scanSecrets(t, this.values);
    }

    /** Заменить все известные секреты на [REDACTED] (по убыванию длины — без хвостов подстрок). */
    redact(text: string): string {
        const vals = [...this.values].sort((a, b) => b.length - a.length);
        let out = text;
        for (const v of vals) {
            out = out.split(v).join('[REDACTED]');
        }
        return out;
    }

    /** Число зарегистрированных значений (для doctor). */
    get count(): number {
        return this.values.size;
    }
}

/** Функция редакции: применяется к любому тексту перед печатью/записью логов. */
export type TRedact = (text: string) => string;

/** Результат разбора — утилита, редцирующая сообщения об ошибках по реестру. */
export function redactError(redact: TRedact, error: string): string {
    return redact(error);
}

/** Результат-обёртка, чтобы не импортировать TResult в каждый вызов. */
export type { TResult };
