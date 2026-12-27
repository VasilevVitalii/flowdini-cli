/**
 * Разрешение относительного пути внутри скоупа (v5 §4, общее правило для всех
 * обработчиков). Единственное место лексической нормализации имён. Запрещены:
 * абсолютные пути, `..`, `\0`, пустые и `.`-компоненты, разделители Windows.
 * Для существующих файлов дополнительно — realpath-containment (K7).
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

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

/** Канонический корень скоупа: realpath, если существует; иначе лексический resolve. */
function canonicalRoot(scopeRoot: string): string {
    try {
        return realpathSync(scopeRoot);
    } catch {
        return resolve(scopeRoot);
    }
}

/**
 * realpath-containment. Канонизирует корень, затем поднимается от `absPath` вверх
 * до ближайшего существующего компонента, realpathSync его и проверяет вложенность
 * в корень. Покрывает: конечный симлинк, симлинк-каталог в середине пути, запись
 * нового файла в каталог-симлинк (ближайший существующий предок = каталог).
 */
export function checkRealpath(scopeRoot: string, absPath: string): TPathResult {
    const rootReal = canonicalRoot(scopeRoot);
    let probe = absPath;
    for (;;) {
        let rp: string;
        try {
            rp = realpathSync(probe);
        } catch (e) {
            const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                return { ok: false, error: `${E_OUT}: ${absPath} (unresolvable)` };
            }
            if (code === 'ENOENT') {
                // Висячий симлинк: realpath падает ENOENT, но lstat видит компонент-симлинк.
                try {
                    if (lstatSync(probe).isSymbolicLink()) {
                        return { ok: false, error: `${E_OUT}: ${absPath} (dangling symlink)` };
                    }
                } catch {
                    /* lstat тоже не видит — компонента реально нет, поднимаемся */
                }
            }
            const parent = dirname(probe);
            if (parent === probe) return { ok: false, error: `${E_OUT}: ${absPath}` };
            probe = parent;
            continue;
        }
        if (!contains(rootReal, rp)) return { ok: false, error: `${E_OUT}: ${absPath} (symlink)` };
        return { ok: true, path: rp };
    }
}
