/**
 * Обработчики БД (v5 §4.7): dbCall + dbSnapshot. Соединение открывается лениво при
 * первом инструменте БД; источник — единственный в fd.db.yaml (Q2/Q3, без `source`).
 */
import { openDb } from '../adapters/db.js';
import type { TFdDbDispatch } from '../adapters/db.js';
import { snapshotObjects } from '../adapters/snapshot.js';
import type {
    TStepCommandDbCallArg,
    TStepCommandDbCallRes,
    TStepCommandDbSnapshotArg,
    TStepCommandDbSnapshotRes,
} from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

export interface TFdDbHandler {
    dbCall(arg: TStepCommandDbCallArg): Promise<TStepCommandDbCallRes>;
    dbSnapshot(arg: TStepCommandDbSnapshotArg): Promise<TStepCommandDbSnapshotRes>;
    close(): Promise<void>;
}

export function makeDbHandler(ctx: TRunContext): TFdDbHandler {
    let db: Promise<TFdDbDispatch> | undefined;

    const getDb = (): Promise<TFdDbDispatch> | { error: string } => {
        const servers = Object.values(ctx.setting.fdDb.db);
        if (servers.length === 0) return { error: 'E_DB_SOURCE: fd.db.yaml: no DB sources' };
        if (servers.length > 1) return { error: 'E_DB_SOURCE: fd.db.yaml: multiple DB sources — exactly one required (Q3)' };
        if (db === undefined) {
            db = openDb(servers[0]).catch((e) => {
                db = undefined;
                throw e;
            });
        }
        return db;
    };

    return {
        async dbCall(arg): Promise<TStepCommandDbCallRes> {
            const d = getDb();
            if ('error' in d) return { error: d.error };
            try {
                const r = await (await d).call(arg.tool, arg.args);
                if (r.error !== undefined) return { error: ctx.redact(r.error) };
                return r;
            } catch (e) {
                return { error: ctx.redact(`E_DB: ${e instanceof Error ? e.message : String(e)}`) };
            }
        },
        async dbSnapshot(arg): Promise<TStepCommandDbSnapshotRes> {
            const onlyCreate = arg.objects.length > 0 && arg.objects.every((o) => o.action === 'create');
            try {
                if (onlyCreate) {
                    // create-снапшоты не требуют соединения с БД (getDdl не нужен).
                    const r = await snapshotObjects(null, ctx.taskPath, arg.objects);
                    if (r.error !== undefined) return { error: ctx.redact(r.error) };
                    return {};
                }
                const d = getDb();
                if ('error' in d) return { error: d.error };
                const r = await snapshotObjects(await d, ctx.taskPath, arg.objects);
                if (r.error !== undefined) return { error: ctx.redact(r.error) };
                return {};
            } catch (e) {
                return { error: ctx.redact(`E_DB: ${e instanceof Error ? e.message : String(e)}`) };
            }
        },
        async close(): Promise<void> {
            if (db !== undefined) {
                try {
                    await (await db).close();
                } catch {
                    /* игнорируем ошибку закрытия */
                }
            }
        },
    };
}
