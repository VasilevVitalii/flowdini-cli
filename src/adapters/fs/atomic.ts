/**
 * Атомарная запись temp+rename и append (v5 §4, §2.3). Единственный механизм
 * целостности файлов (Q13.2): запись в `.fd-tmp-<hex>` → rename поверх цели.
 * fsync не делается: долговечность отдельной записи не заявляется, восстановление
 * идёт по содержимому журнала задачи. temp уникален, создаётся 0600 (umask-независимо);
 * при ошибке удаляется, только если создан нами (коллизию wx не трогаем).
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    let owned = false;
    let fd: number | undefined;
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        tmp = tmpPath(fullPath);
        fd = openSync(tmp, 'wx', 0o600); // 0600 при создании — без umask-утечки
        owned = true;
        writeFileSync(fd, content); // пишет до конца либо бросает (writeSync мог бы частично записать)
        closeSync(fd);
        fd = undefined;
        const mode = existingMode(fullPath);
        if (mode !== undefined) chmodSync(tmp, mode);
        renameSync(tmp, fullPath);
        tmp = undefined;
        return {};
    } catch (e) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                /* best-effort */
            }
        }
        if (owned && tmp !== undefined) {
            try {
                rmSync(tmp, { force: true });
            } catch {
                /* мусор чистим best-effort */
            }
        }
        return { error: err(e) };
    }
}

/** Дописывание: читаем старое + append в памяти + атомарная замена (temp+rename).
 * opts.ensureBlankLineBefore — гарантировать пустую строку перед новым содержимым:
 * заголовок нового сообщения не приклеивается к последней строке файла, если человек
 * правил его вручную и оставил без завершающей пустой строки. */
export function atomicAppend(
    fullPath: string,
    content: string,
    opts?: { ensureBlankLineBefore?: boolean },
): TFsResult {
    let tmp: string | undefined;
    let owned = false;
    let fd: number | undefined;
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        let existing = Buffer.alloc(0);
        try {
            existing = readFileSync(fullPath); // Buffer — не портим не-UTF-8 байты (chat.md правит человек)
        } catch (e) {
            if (!isEnoent(e)) return { error: err(e) };
            // файла нет — дописываем в пустой
        }
        let prefix = Buffer.alloc(0);
        if (opts?.ensureBlankLineBefore && existing.length > 0) {
            const nl = 0x0a;
            const last1 = existing[existing.length - 1];
            const last2 = existing.length >= 2 ? existing[existing.length - 2] : undefined;
            if (last1 !== nl) prefix = Buffer.from('\n\n'); // текст в конце → нужна пустая строка
            else if (last2 !== nl) prefix = Buffer.from('\n'); // один \n → добавить ещё один
        }
        tmp = tmpPath(fullPath);
        fd = openSync(tmp, 'wx', 0o600);
        owned = true;
        writeFileSync(fd, Buffer.concat([existing, prefix, Buffer.from(content, 'utf8')])); // до конца либо бросок
        closeSync(fd);
        fd = undefined;
        const mode = existingMode(fullPath);
        if (mode !== undefined) chmodSync(tmp, mode);
        renameSync(tmp, fullPath);
        tmp = undefined;
        return {};
    } catch (e) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                /* best-effort */
            }
        }
        if (owned && tmp !== undefined) {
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
