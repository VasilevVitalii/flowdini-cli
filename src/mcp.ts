// MCP-клиент к vv-db-mcp (stdio). Без лога вызовов (решение владельца, 2026-11-22).
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from './version.js';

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
  // Self-spawn: встроенный сервер (vv-db-mcp) забандлен в тот же бинарник, что и
  // flowdini. Поднимаем его как подпроцесс самим собой с флагом --mcp-serve.
  const client = new Client({ name: 'flowdini', version: VERSION });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--mcp-serve', '--config', resolve(configPath)],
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
