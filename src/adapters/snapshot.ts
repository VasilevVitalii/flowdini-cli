/**
 * Снапшоты «до» (вариант B, Q14): движок задаёт объекты и имена файлов
 * objects/object-XXXX.md, рантайм добывает DDL (getDdl) для edit/delete и пишет
 * файлы (create — пустой). Существующий файл не переснимается.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TSnapshotObject } from '../ports/engine-contract.js';
import { atomicWrite } from './fs/atomic.js';
import { checkRealpath, resolveInScope } from './fs/paths.js';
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
    db: TFdDbDispatch | null,
    taskPath: string,
    objects: TSnapshotObject[],
): Promise<{ error?: string }> {
    for (const o of objects) {
        const rr = resolveInScope(taskPath, o.filePath);
        if (!rr.ok) return { error: rr.error };
        const sc = checkRealpath(taskPath, rr.path);
        if (!sc.ok) return { error: sc.error };
        const full = rr.path;
        if (existsSync(full)) {
            if (statSync(full).isFile()) continue;
            return { error: `E_DB_SNAPSHOT: ${o.filePath}: exists but is not a regular file` };
        }
        mkdirSync(dirname(full), { recursive: true });
        if (o.action === 'create') {
            const w = atomicWrite(full, '');
            if (w.error !== undefined) return { error: w.error };
            continue;
        }
        if (!(DDL_KINDS as readonly string[]).includes(o.objKind)) {
            return { error: `E_DB_SNAPSHOT: ${o.obj}: obj-kind "${o.objKind}" is not supported by getDdl (view|procedure|function|trigger)` };
        }
        const { schema, name } = splitObjectPath(o.obj);
        if (db === null) return { error: `E_DB_SNAPSHOT: ${o.obj}: DB connection required (getDdl)` };
        const r = await db.call('getDdl', { name, objectType: o.objKind, ...(schema !== undefined ? { schema } : {}) });
        if (r.error !== undefined) return { error: `E_DB_SNAPSHOT: ${o.obj}: ${r.error}` };
        const defs = (r.result as { definitions?: TDefinition[] } | undefined)?.definitions ?? [];
        if (defs.length === 0) return { error: `E_DB_SNAPSHOT: ${o.obj}: object not found in DB (getDdl empty)` };
        for (const d of defs) {
            if (d.definition === null) return { error: `E_DB_SNAPSHOT: ${o.obj}: definition unavailable (encryption/permissions)` };
        }
        const re = checkRealpath(taskPath, full);
        if (!re.ok) return { error: re.error };
        const w = atomicWrite(full, renderDefinitions(defs));
        if (w.error !== undefined) return { error: w.error };
    }
    return {};
}
