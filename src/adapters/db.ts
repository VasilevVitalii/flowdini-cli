/**
 * Прямое подключение к БД поверх `vv-db-connection` (in-process). Диспетчер шести
 * инструментов. Ошибки — как `{ error }` с кодом E_DB_*, а не исключения.
 */
import { DbConnection } from 'vv-db-connection';
import type { TConnectionParam, TDbParam } from 'vv-db-connection';
import type { TSettingFdDbServer } from './engine-settings.js';

export interface TFdDbCallRes {
    result?: unknown;
    error?: string;
}

export interface TFdDbDispatch {
    call: (tool: string, args: Record<string, unknown>) => Promise<TFdDbCallRes>;
    close: () => Promise<void>;
}

/** Маппинг fd.db.yaml (TSettingFdDbServer) → TConnectionParam vv-db-connection. */
export function toConnectionParam(s: TSettingFdDbServer): TConnectionParam {
    switch (s.kind) {
        case 'mssql':
            return {
                kind: 'mssql',
                server: s.host,
                port: s.port,
                database: s.base,
                auth: { kind: 'mssql', user: s.login, password: s.password },
            };
        case 'pg': {
            if (s.base === undefined) throw new Error('toConnectionParam: pg requires "base"');
            return { kind: 'pg', host: s.host, port: s.port, database: s.base, user: s.login, password: s.password };
        }
        case 'fb': {
            if (s.base === undefined) throw new Error('toConnectionParam: fb requires "base"');
            return { kind: 'fb', host: s.host, port: s.port, database: s.base, user: s.login, password: s.password };
        }
        case 'ora': {
            if (s.service === undefined) throw new Error('toConnectionParam: ora requires "service"');
            return { kind: 'ora', host: s.host, port: s.port, service: s.service, user: s.login, password: s.password };
        }
        default:
            throw new Error(`toConnectionParam: unknown kind "${s.kind}"`);
    }
}

function strOrUndef(v: unknown): string | undefined {
    return typeof v === 'string' ? v : undefined;
}

async function dispatch(db: DbConnection, tool: string, args: Record<string, unknown>): Promise<TFdDbCallRes> {
    switch (tool) {
        case 'execSql': {
            const sql = typeof args.sql === 'string' ? args.sql : '';
            if (sql.trim() === '') return { error: 'E_DB_ARGS: execSql: "sql" (string) is required' };
            const params = Array.isArray(args.params) ? (args.params as TDbParam[]) : [];
            const res = await db.exec(sql, params);
            if (!res.ok) return { error: `E_DB_EXEC: ${JSON.stringify(res.error)}` };
            const resultSets = res.result.map((rs) => ({
                columns: rs.schema.map((c) => ({ name: c.name, type: c.kind })),
                rows: rs.rows,
                rowCount: rs.rows.length,
                ...(rs.rowsAffected !== undefined ? { rowsAffected: rs.rowsAffected } : {}),
            }));
            return { result: { resultSets } };
        }
        case 'getDdl': {
            const name = typeof args.name === 'string' ? args.name : '';
            const objectType = args.objectType;
            if (
                name === '' ||
                (objectType !== 'view' && objectType !== 'procedure' && objectType !== 'function' && objectType !== 'trigger')
            ) {
                return { error: 'E_DB_ARGS: getDdl: "name" (string) and "objectType" (view|procedure|function|trigger) are required' };
            }
            const res = await db.meta.getDdl({
                schema: strOrUndef(args.schema),
                name,
                objectType,
                table: strOrUndef(args.table),
            });
            return res.ok ? { result: { definitions: res.result } } : { error: `E_DB_META: ${JSON.stringify(res.error)}` };
        }
        case 'describeTable': {
            const table = typeof args.table === 'string' ? args.table : '';
            if (table === '') return { error: 'E_DB_ARGS: describeTable: "table" (string) is required' };
            const res = await db.meta.describeTable({ schema: strOrUndef(args.schema), table });
            return res.ok ? { result: { table: res.result } } : { error: `E_DB_META: ${JSON.stringify(res.error)}` };
        }
        case 'listTables': {
            const res = await db.meta.listTables({ schema: strOrUndef(args.schema) });
            return res.ok ? { result: { tables: res.result } } : { error: `E_DB_META: ${JSON.stringify(res.error)}` };
        }
        case 'listViews': {
            const res = await db.meta.listViews({ schema: strOrUndef(args.schema) });
            return res.ok ? { result: { views: res.result } } : { error: `E_DB_META: ${JSON.stringify(res.error)}` };
        }
        case 'listRoutines': {
            const kind = args.kind === 'procedure' || args.kind === 'function' ? args.kind : undefined;
            const res = await db.meta.listRoutines({ schema: strOrUndef(args.schema), kind });
            return res.ok ? { result: { routines: res.result } } : { error: `E_DB_META: ${JSON.stringify(res.error)}` };
        }
        default:
            return { error: `E_DB_TOOL: unknown DB tool "${tool}"` };
    }
}

/** Открыть соединение по TSettingFdDbServer (маппинг — toConnectionParam). */
export async function openDb(server: TSettingFdDbServer): Promise<TFdDbDispatch> {
    let db: DbConnection;
    try {
        db = new DbConnection(toConnectionParam(server));
    } catch (e) {
        throw new Error(`E_DB_CONN: ${(e as Error).message}`);
    }
    return {
        call: (tool, args) => dispatch(db, tool, args),
        close: () => db.close(),
    };
}
