/**
 * Атомарная запись temp+rename и append (v5 §4, §2.3). Единственный механизм
 * целостности файлов (Q13.2): запись в `<путь>.fd-tmp` → rename поверх цели.
 * fsync не делается: долговечность отдельной записи не заявляется, восстановление
 * идёт по содержимому журнала задачи. Имя temp детерминировано (<имя>.fd-tmp),
 * чтобы оборванный запуск не оставлял мусор — следующий перезапишет тот же temp.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type TFsResult = { error?: string };

function err(e: unknown): string {
    return `FS: ${e instanceof Error ? e.message : String(e)}`;
}

/** Атомарная запись содержимого целиком (перезапись). Родительские каталоги создаются. */
export function atomicWrite(fullPath: string, content: string): TFsResult {
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        const tmp = `${fullPath}.fd-tmp`;
        writeFileSync(tmp, content, 'utf8');
        renameSync(tmp, fullPath);
        return {};
    } catch (e) {
        return { error: err(e) };
    }
}

/** Дописывание через O_APPEND|O_CREAT: один write, close. Файла нет → создаётся. */
export function atomicAppend(fullPath: string, content: string): TFsResult {
    try {
        mkdirSync(dirname(fullPath), { recursive: true });
        appendFileSync(fullPath, content, { encoding: 'utf8', flag: 'a' });
        return {};
    } catch (e) {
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
