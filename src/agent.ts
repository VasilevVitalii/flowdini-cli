// Роль-агент: tool-calling цикл поверх LLM. Возвращает итоговый текст раздела.
import { chat } from './llm.js';
import type { TFdChatMessage, TFdTool, TFdUsage } from './llm.js';

export interface TFdRunRoleOpts {
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  user: string;
  tools?: TFdTool[];
  callTool?: (name: string, args: Record<string, unknown>) => Promise<string>;
  maxTurns?: number;
  onUsage?: (usage: TFdUsage | undefined, model: string, baseUrl: string) => void;
}

export async function runRole(opts: TFdRunRoleOpts): Promise<string> {
  const maxTurns = opts.maxTurns ?? 8;
  const messages: TFdChatMessage[] = [
    { role: 'system', content: opts.system },
    { role: 'user', content: opts.user },
  ];
  for (let turn = 0; turn < maxTurns; turn++) {
    const msg = await chat(opts.baseUrl, opts.apiKey, opts.model, messages, opts.tools, 180_000, opts.onUsage);
    if (msg.tool_calls !== undefined && msg.tool_calls.length > 0) {
      if (opts.callTool === undefined) {
        throw new Error(`LLM requested tool ${msg.tool_calls[0].function.name}, but callTool is not set`);
      }
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        let result: string;
        try {
          let args: Record<string, unknown> = {};
          if (tc.function.arguments) {
            const parsed = JSON.parse(tc.function.arguments) as unknown;
            // arguments обязан быть JSON-объектом; null/массив/примитив — нарушение формы.
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error(`LLM: tool ${tc.function.name} arguments is not an object`);
            }
            args = parsed as Record<string, unknown>;
          }
          result = await opts.callTool(tc.function.name, args);
        } catch (e) {
          result = `ERROR: ${(e as Error).message}`;
        }
        messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
      }
      continue;
    }
    return msg.content ?? '';
  }
  throw new Error(`LLM: turn limit exceeded (${maxTurns})`);
}
