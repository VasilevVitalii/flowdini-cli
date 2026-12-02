// MCP-клиент к vv-db-mcp (stdio). Без лога вызовов (решение владельца, 2026-11-22).
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Версия MCP-клиента = версия flowdini-cli (единый источник — package.json).
const require = createRequire(import.meta.url);
const { version: cliVersion } = require('../package.json') as { version: string };

export interface TFdMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TFdMcpClient {
  tools: TFdMcpTool[];
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  close: () => Promise<void>;
}

/** Поднять vv-db-mcp (npm-пакет, встроен в flowdini) как stdio-подпроцесс и отдать клиент.
 * `configPath` — файл настроек сервера (.connect.json: коннекты БД). */
export async function startMcp(configPath: string): Promise<TFdMcpClient> {
  // Путь к dist/cli.js встроенного сервера: резолвим package.json пакета из node_modules,
  // рядом с ним лежит входная точка (bin). Не зависит от cwd и от внешнего каталога.
  const pkgJson = require.resolve('vv-db-mcp/package.json');
  const cliJs = join(dirname(pkgJson), 'dist', 'cli.js');
  const client = new Client({ name: 'flowdini', version: cliVersion });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, '--config', resolve(configPath)],
    stderr: 'inherit',
  });
  let tools: TFdMcpTool[];
  try {
    await client.connect(transport);
    const list = await client.listTools();
    tools = list.tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
    }));
  } catch (e) {
    // Сбой на подъёме: не оставляем дочерний процесс/клиент висеть (lifecycle).
    await client.close().catch(() => {});
    throw e;
  }
  const call = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    const res = (await client.callTool({ name: tool, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    // Только text-части, через \n (не впустую — иначе несколько частей склеиваются в кашу).
    const text = (res.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');
    if (res.isError === true) {
      throw new Error(`MCP ${tool}: ${text || '(пустое сообщение об ошибке)'}`);
    }
    return text;
  };
  return { tools, call, close: () => client.close() };
}

/** Встроенный набор MCP-серверов flowdini: алиас (в fd.mcp.yaml) → спавнер.
 *  Сейчас один — `database` (= vv-db-mcp). Новые встроенные серверы добавляются сюда. */
export const BUILTIN_MCP: Readonly<Record<string, (configPath: string) => Promise<TFdMcpClient>>> = {
  database: startMcp,
};
