/**
 * Снапшоты «до» (вариант B, Q14): движок задаёт объекты и имена файлов
 * objects/object-XXXX.md, рантайм добывает DDL (getDdl) для edit/delete и пишет
 * файлы (create — пустой). Существующий файл не переснимается.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TSnapshotObject } from '../ports/engine-contract.js';
import type { TFdDbDispatch } from './db.js';

const DDL_KINDS = ['view', 'procedure', 'function', 'trigger'] as const;

interface TDefinition {
    schema: string | null;
    name: string;
    table: string | null;
    objectType: string;
    definition: string | null;
}

function splitObjectPath(obj: string): { schema: string | undefined; name: string } {
    const i = obj.indexOf('.');
    if (i <= 0) return { schema: undefined, name: obj };
    return { schema: obj.slice(0, i), name: obj.slice(i + 1) };
}

function renderDefinitions(defs: TDefinition[]): string {
    return defs.map((d) => '```sql\n' + d.definition + '\n```').join('\n\n') + '\n';
}

/** Снять снапшоты. Возвращает { error } при сбое; успех — {}. */
export async function snapshotObjects(
    db: TFdDbDispatch,
    taskPath: string,
    objects: TSnapshotObject[],
): Promise<{ error?: string }> {
    for (const o of objects) {
        const full = join(taskPath, o.filePath);
        if (existsSync(full)) continue;
        mkdirSync(dirname(full), { recursive: true });
        if (o.action === 'create') {
            writeFileSync(full, '', 'utf8');
            continue;
        }
        if (!(DDL_KINDS as readonly string[]).includes(o.objKind)) {
            return { error: `E_DB_SNAPSHOT: ${o.obj}: obj-kind "${o.objKind}" не поддерживается getDdl (view|procedure|function|trigger)` };
        }
        const { schema, name } = splitObjectPath(o.obj);
        const r = await db.call('getDdl', { name, objectType: o.objKind, ...(schema !== undefined ? { schema } : {}) });
        if (r.error !== undefined) return { error: `E_DB_SNAPSHOT: ${o.obj}: ${r.error}` };
        const defs = (r.result as { definitions?: TDefinition[] } | undefined)?.definitions ?? [];
        if (defs.length === 0) return { error: `E_DB_SNAPSHOT: ${o.obj}: объект не найден в БД (getDdl пуст)` };
        for (const d of defs) {
            if (d.definition === null) return { error: `E_DB_SNAPSHOT: ${o.obj}: definition недоступен (шифрование/права)` };
        }
        writeFileSync(full, renderDefinitions(defs), 'utf8');
    }
    return {};
}
