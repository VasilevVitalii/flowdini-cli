// Прямое подключение к БД поверх `vv-db-connection` (in-process), без MCP-подпроцесса.
// Бывший mcp.ts: self-spawn `vv-db-mcp --mcp-serve` заменён на локальный реестр
// host-инструментов. Домен (каталог `db.meta.*`, `exec`) живёт в `vv-db-connection`;
// `vv-db-mcp` остаётся тонкой MCP-обёрткой для внешних клиентов (Claude Desktop и пр.).
import { DbConnection } from 'vv-db-connection';
import type { DbMeta, TConnectionParam, TDbParam } from 'vv-db-connection';

/** Описание host-инструмента БД (OpenAI-style function definition). */
export interface TFdDbTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Клиент БД: реестр инструментов для агента + прямой доступ к каталогу для хоста. */
export interface TFdDbClient {
  tools: TFdDbTool[];
  /** Вызов инструмента агентом; возвращает JSON-строку `{ok,…}` / `{ok:false,error}`. */
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  /** Прямой доступ к каталогу метаданных для хост-логики (probeDefinition). */
  meta: DbMeta;
  close: () => Promise<void>;
}

/** Ошибка параметров соединения (fd.db.yaml) — выводится как есть. */
export class DbConfigError extends Error {
  constructor(messages: string[]) {
    super(messages.join('\n'));
    this.name = 'DbConfigError';
  }
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function okJson(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload });
}

function failJson(message: string): string {
  return JSON.stringify({ ok: false, error: { message } });
}

async function dispatch(
  db: DbConnection,
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (tool) {
    case 'execSql': {
      const sql = typeof args.sql === 'string' ? args.sql : '';
      if (sql.trim() === '') return failJson('execSql: "sql" (string) is required');
      const params = Array.isArray(args.params) ? (args.params as TDbParam[]) : [];
      const res = await db.exec(sql, params);
      if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
      const resultSets = res.result.map((rs) => ({
        columns: rs.schema.map((c) => ({ name: c.name, type: c.kind })),
        rows: rs.rows,
        rowCount: rs.rows.length,
        ...(rs.rowsAffected !== undefined ? { rowsAffected: rs.rowsAffected } : {}),
      }));
      return okJson({ resultSets });
    }
    case 'getDdl': {
      const name = typeof args.name === 'string' ? args.name : '';
      const objectType = args.objectType;
      if (name === '' || (objectType !== 'view' && objectType !== 'procedure' && objectType !== 'function' && objectType !== 'trigger')) {
        return failJson('getDdl: "name" (string) and "objectType" (view|procedure|function|trigger) are required');
      }
      const res = await db.meta.getDdl({
        schema: strOrUndef(args.schema),
        name,
        objectType,
        table: strOrUndef(args.table),
      });
      return res.ok ? okJson({ definitions: res.result }) : JSON.stringify({ ok: false, error: res.error });
    }
    case 'describeTable': {
      const table = typeof args.table === 'string' ? args.table : '';
      if (table === '') return failJson('describeTable: "table" (string) is required');
      const res = await db.meta.describeTable({ schema: strOrUndef(args.schema), table });
      return res.ok ? okJson({ table: res.result }) : JSON.stringify({ ok: false, error: res.error });
    }
    case 'listTables': {
      const res = await db.meta.listTables({ schema: strOrUndef(args.schema) });
      return res.ok ? okJson({ tables: res.result }) : JSON.stringify({ ok: false, error: res.error });
    }
    case 'listViews': {
      const res = await db.meta.listViews({ schema: strOrUndef(args.schema) });
      return res.ok ? okJson({ views: res.result }) : JSON.stringify({ ok: false, error: res.error });
    }
    case 'listRoutines': {
      const kind = args.kind === 'procedure' || args.kind === 'function' ? args.kind : undefined;
      const res = await db.meta.listRoutines({ schema: strOrUndef(args.schema), kind });
      return res.ok ? okJson({ routines: res.result }) : JSON.stringify({ ok: false, error: res.error });
    }
    default:
      return failJson(`unknown DB tool: ${tool}`);
  }
}

const TOOLS: TFdDbTool[] = [
  {
    name: 'execSql',
    description: 'Run SQL (DDL/DML/SELECT). May edit procedures, functions and views; table DDL and data changes only when permitted by the role.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SQL statement' },
        params: { type: 'array', description: 'Query parameters ({ name, value?, type? })' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'getDdl',
    description: 'Definition text of a database object (view / procedure / function / trigger).',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'string', description: 'Schema (defaults to the connection schema)' },
        name: { type: 'string', description: 'Object name' },
        objectType: { type: 'string', enum: ['view', 'procedure', 'function', 'trigger'] },
        table: { type: 'string', description: 'For a trigger — the table it is attached to' },
      },
      required: ['name', 'objectType'],
    },
  },
  {
    name: 'describeTable',
    description: 'Structure of a table or view: columns and primary key.',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'string' },
        table: { type: 'string', description: 'Table/view name' },
      },
      required: ['table'],
    },
  },
  {
    name: 'listTables',
    description: 'List of tables (optionally in a given schema).',
    inputSchema: {
      type: 'object',
      properties: { schema: { type: 'string' } },
    },
  },
  {
    name: 'listViews',
    description: 'List of views (optionally in a given schema).',
    inputSchema: {
      type: 'object',
      properties: { schema: { type: 'string' } },
    },
  },
  {
    name: 'listRoutines',
    description: 'List of stored procedures and functions (optionally in a given schema).',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'string' },
        kind: { type: 'string', enum: ['procedure', 'function'] },
      },
    },
  },
];

/**
 * Открыть соединение по параметрам TConnectionParam (fd.db.yaml, смапленным в config.ts).
 * Раньше читал `.connect.json` (формат vv-db-mcp) — заменено прямыми настройками.
 */
export async function openDb(param: TConnectionParam): Promise<TFdDbClient> {
  let db: DbConnection;
  try {
    db = new DbConnection(param);
  } catch (e) {
    throw new DbConfigError([`connection: ${(e as Error).message}`]);
  }
  return {
    tools: TOOLS,
    call: (tool, args) => dispatch(db, tool, args),
    meta: db.meta,
    close: () => db.close(),
  };
}
