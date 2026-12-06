// Прямое подключение к БД поверх `vv-db-connection` (in-process), без MCP-подпроцесса.
// Бывший mcp.ts: self-spawn `vv-db-mcp --mcp-serve` заменён на локальный реестр
// host-инструментов. Домен (каталог `db.meta.*`, `exec`) живёт в `vv-db-connection`;
// `vv-db-mcp` остаётся тонкой MCP-обёрткой для внешних клиентов (Claude Desktop и пр.).
import { readFile } from 'node:fs/promises';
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

/** Ошибка конфигурации подключения (.connect.json) — выводится как есть. */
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
    description: 'Выполнить SQL (DDL/DML/SELECT). Править процедуры, функции и представления; DDL таблиц и изменение данных — только с разрешения роли.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SQL-запрос' },
        params: { type: 'array', description: 'Параметры запроса ({ name, value?, type? })' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'getDdl',
    description: 'Текст определения объекта БД (view / procedure / function / trigger).',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'string', description: 'Схема (по умолчанию — схема подключения)' },
        name: { type: 'string', description: 'Имя объекта' },
        objectType: { type: 'string', enum: ['view', 'procedure', 'function', 'trigger'] },
        table: { type: 'string', description: 'Для триггера — таблица, на которой он висит' },
      },
      required: ['name', 'objectType'],
    },
  },
  {
    name: 'describeTable',
    description: 'Структура таблицы или представления: колонки и первичный ключ.',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'string' },
        table: { type: 'string', description: 'Имя таблицы/представления' },
      },
      required: ['table'],
    },
  },
  {
    name: 'listTables',
    description: 'Список таблиц (опционально — в заданной схеме).',
    inputSchema: {
      type: 'object',
      properties: { schema: { type: 'string' } },
    },
  },
  {
    name: 'listViews',
    description: 'Список представлений (опционально — в заданной схеме).',
    inputSchema: {
      type: 'object',
      properties: { schema: { type: 'string' } },
    },
  },
  {
    name: 'listRoutines',
    description: 'Список хранимых процедур и функций (опционально — в заданной схеме).',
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
 * Открыть соединение из `.connect.json` (формат vv-db-mcp: `{ connections: [...] }`).
 * `connectionName` — имя записи внутри файла (по умолчанию `mssql`).
 */
export async function openDb(configPath: string, connectionName = 'mssql'): Promise<TFdDbClient> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (e) {
    throw new DbConfigError([`cannot read DB config ${configPath}: ${(e as Error).message}`]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const m = /line (\d+) column (\d+)/.exec((e as Error).message);
    throw new DbConfigError([
      m !== null
        ? `DB config ${configPath} is not valid JSON (line ${m[1]}, column ${m[2]})`
        : `DB config ${configPath} is not valid JSON`,
    ]);
  }
  const connections = (parsed as { connections?: unknown }).connections;
  if (!Array.isArray(connections) || connections.length === 0) {
    throw new DbConfigError([`DB config ${configPath}: "connections" must be a non-empty array`]);
  }
  const found = connections.find(
    (c) => (c as { name?: unknown } | null)?.name === connectionName,
  );
  if (found === undefined) {
    const names = connections
      .map((c) => JSON.stringify((c as { name?: unknown } | null)?.name))
      .join(', ');
    throw new DbConfigError([
      `DB config ${configPath}: connection "${connectionName}" not found (known: ${names || '—'})`,
    ]);
  }
  // Запись = { name, description?, ...param }; всё, кроме служебных полей, — параметры соединения.
  const { name: _name, description: _description, ...param } = found as Record<string, unknown>;
  let db: DbConnection;
  try {
    db = new DbConnection(param as TConnectionParam);
  } catch (e) {
    throw new DbConfigError([`connection "${connectionName}": ${(e as Error).message}`]);
  }
  return {
    tools: TOOLS,
    call: (tool, args) => dispatch(db, tool, args),
    meta: db.meta,
    close: () => db.close(),
  };
}
