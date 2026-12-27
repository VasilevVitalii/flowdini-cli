/**
 * Разрешение относительного пути внутри скоупа (v5 §4, общее правило для всех
 * обработчиков). Единственное место лексической нормализации имён. Запрещены:
 * абсолютные пути, `..`, `\0`, пустые и `.`-компоненты, разделители Windows.
 * Для существующих файлов дополнительно — realpath-containment (K7).
 */
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export type TPathResult = { ok: true; path: string } | { ok: false; error: string };

const E_OUT = 'E_PATH_OUT_OF_SCOPE';

/** Лексическая проверка относительного имени (до конкатенации со скоупом). */
export function isSafeRelative(rel: string): boolean {
    if (rel === '' || rel.includes('\0')) return false;
    if (rel.startsWith('/') || rel.startsWith('\\')) return false;
    if (/^[A-Za-z]:/.test(rel)) return false; // Windows drive
    if (rel.includes('\\')) return false;
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
    return true;
}

function contains(root: string, p: string): boolean {
    return p === root || p.startsWith(root + sep);
}

/**
 * Разрешить `rel` внутри `scopeRoot`. Не читает/не создаёт файл — только имя.
 * Возвращает абсолютный путь или ошибку скоупа.
 */
export function resolveInScope(scopeRoot: string, rel: string): TPathResult {
    if (!isSafeRelative(rel)) return { ok: false, error: `${E_OUT}: ${JSON.stringify(rel)}` };
    const p = resolve(scopeRoot, rel);
    if (!contains(resolve(scopeRoot), p)) return { ok: false, error: `${E_OUT}: ${rel}` };
    return { ok: true, path: p };
}

/** realpath-containment: если файл существует — проверить, что его настоящий путь в скоупе. */
export function checkRealpath(scopeRoot: string, absPath: string): TPathResult | null {
    let rp: string;
    try {
        rp = realpathSync(absPath);
    } catch {
        return null; // файла нет — нечего проверять (для записи)
    }
    if (!contains(resolve(scopeRoot), rp)) return { ok: false, error: `${E_OUT}: ${absPath} (symlink)` };
    return { ok: true, path: rp };
}
