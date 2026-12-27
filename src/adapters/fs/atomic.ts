/**
 * Атомарная запись temp+rename и append (v5 §4, §2.3). Единственный механизм
 * целостности файлов (Q13.2): запись в `.fd-tmp-<hex>` → rename поверх цели.
 * fsync не делается: долговечность отдельной записи не заявляется, восстановление
 * идёт по содержимому журнала задачи. temp уникален; при ошибке удаляется.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type TFsResult = { error?: string };

function err(e: unknown): string {
    return `FS: ${e instanceof Error ? e.message : String(e)}`;
}

/** Уникальное имя temp в каталоге цели: не предсказуемо, не затирает чужой файл. */
function tmpPath(fullPath: string): string {
    return join(dirname(fullPath), `.fd-tmp-${randomBytes(6).toString('hex')}`);
}

function isEnoent(e: unknown): boolean {
    return e instanceof Error && (e as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Режим существующего файла (для сохранения прав при замене); undefined — файла нет. */
function existingMode(fullPath: string): number | undefined {
    try {
        return statSync(fullPath).mode & 0o7777;
    } catch {
        return undefined;
    }
}

/** Атомарная запись содержимого целиком (перезапись). Родительские каталоги создаются. */
export function atomicWrite(fullPath: string, content: string): TFsResult {
    let tmp: string | undefined;
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        tmp = tmpPath(fullPath);
        writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
        const mode = existingMode(fullPath);
        if (mode !== undefined) chmodSync(tmp, mode);
        renameSync(tmp, fullPath);
        tmp = undefined;
        return {};
    } catch (e) {
        if (tmp !== undefined) {
            try {
                rmSync(tmp, { force: true });
            } catch {
                /* мусор чистим best-effort */
            }
        }
        return { error: err(e) };
    }
}

/** Дописывание: читаем старое + append в памяти + атомарная замена (temp+rename). */
export function atomicAppend(fullPath: string, content: string): TFsResult {
    let tmp: string | undefined;
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        let existing = '';
        try {
            existing = readFileSync(fullPath, 'utf8');
        } catch (e) {
            if (!isEnoent(e)) return { error: err(e) };
            // файла нет — дописываем в пустой
        }
        tmp = tmpPath(fullPath);
        writeFileSync(tmp, existing + content, { encoding: 'utf8', flag: 'wx' });
        const mode = existingMode(fullPath);
        if (mode !== undefined) chmodSync(tmp, mode);
        renameSync(tmp, fullPath);
        tmp = undefined;
        return {};
    } catch (e) {
        if (tmp !== undefined) {
            try {
                rmSync(tmp, { force: true });
            } catch {
                /* мусор чистим best-effort */
            }
        }
        return { error: err(e) };
    }
}

/** Удаление; отсутствующий файл — успех (идемпотентность повтора). */
export function atomicDelete(fullPath: string): TFsResult {
    try {
        rmSync(fullPath, { force: true });
        return {};
    } catch (e) {
        return { error: err(e) };
    }
}
