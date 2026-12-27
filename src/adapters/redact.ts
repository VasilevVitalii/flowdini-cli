/**
 * Реестр секретов и редакция вывода (v5 §6.5). Секреты лежат прямо в конфигах
 * (Q7); регистрация — синтаксический скан текстов конфигов до их разбора, чтобы
 * ошибка парсера не вывела значение. Редakция применяется на границах вывода:
 * stdout/stderr, crash.log, price.csv, сообщения об ошибках, стеки -vv.
 */
import type { TResult } from '../ports/engine-contract.js';

/** Ключи, чьи скалярные значения считаются секретами при скане текстов конфигов. */
const SECRET_KEY_RE = /^(api-key|apiKey|apikey|api_key|password|dsn|token|secret|authorization)$/;

/** Пустое значение — не секрет (заглушка `<...>`, `env:`, `file:`). */
function isEmpty(v: string): boolean {
    return v.trim() === '' || v.trim().startsWith('<') || v.includes('${');
}

/** Собрать значения секретов по строкам текста конфига (best-effort, до разбора). */
export function scanSecrets(text: string, out: Set<string>): void {
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.+?)\s*$/);
        if (m === null) continue;
        const key = m[1];
        if (!SECRET_KEY_RE.test(key)) continue;
        let value = m[2].trim();
        // снять кавычки и trailing-комментарий
        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        } else {
            const hash = value.indexOf(' #');
            if (hash >= 0) value = value.slice(0, hash).trim();
        }
        if (!isEmpty(value) && value.length >= 4) out.add(value);
    }
}

export class SecretRegistry {
    private readonly values = new Set<string>();

    /** Добавить скалярное значение секрета (по значению). */
    addValue(value: string): void {
        if (!isEmpty(value) && value.length >= 4) this.values.add(value);
    }

    /** Зарегистрировать секреты из сырых текстов конфигов (до разбора). */
    addFromTexts(texts: string[]): void {
        for (const t of texts) scanSecrets(t, this.values);
    }

    /** Заменить все известные секреты на [REDACTED]. */
    redact(text: string): string {
        let out = text;
        for (const v of this.values) {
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
