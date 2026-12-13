// OpenAI-совместимый LLM-клиент (chat/completions). Без внешних SDK — fetch.
export interface TFdToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface TFdChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: TFdToolCall[];
  tool_call_id?: string;
}

export interface TFdTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Usage из ответа провайдера (токены + готовая стоимость RouterAI в ₽). */
export interface TFdUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  cost?: number;
}

export async function chat(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: TFdChatMessage[],
  tools?: TFdTool[],
  timeoutMs = 180_000,
  onUsage?: (usage: TFdUsage | undefined, model: string, baseUrl: string) => void,
): Promise<TFdChatMessage> {
  const body: Record<string, unknown> = { model, messages };
  if (tools !== undefined && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
  }
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`LLM ${res.status}: ${text.slice(0, 500)}`);
  }
  const data = (await res.json()) as {
    choices?: {
      message?: { role?: string; content?: string | null; tool_calls?: TFdToolCall[] };
      finish_reason?: string | null;
    }[];
    usage?: TFdUsage;
  };
  // Учёт расхода срабатывает до валидаций ответа: вызов уже оплачен, даже если
  // ответ дальше признан битым (truncated и т.п.). Колбэк не бросает.
  if (onUsage) {
    onUsage(data.usage, model, baseUrl);
  }
  const choice = data.choices?.[0];
  if (!choice) throw new Error('LLM: empty response (no choices)');
  const msg = choice.message;
  if (!msg) throw new Error('LLM: empty response (no message)');
  // Усечённый по лимиту ответ нельзя принимать за готовое тело CODE/FIX.
  if (choice.finish_reason === 'length') {
    throw new Error('LLM: response truncated by provider (finish_reason=length)');
  }
  // fail-closed: ответ модели — только роль `assistant` (или отсутствует), иначе сбой.
  const role = msg.role;
  if (role !== undefined && role !== 'assistant') {
    throw new Error(`LLM: unknown response role: "${role}"`);
  }
  const rawContent = msg.content;
  if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
    throw new Error('LLM: response content is not a string');
  }
  const content = rawContent ?? null;
  if (msg.tool_calls !== undefined) {
    const raw = msg.tool_calls as unknown;
    if (!Array.isArray(raw)) {
      throw new Error('LLM: tool_calls is not an array');
    }
    for (const el of raw) {
      const tc = el as { id?: unknown; type?: unknown; function?: unknown } | null;
      if (tc === null || typeof tc !== 'object') throw new Error('LLM: tool_calls element is not an object');
      if (typeof tc.id !== 'string' || tc.id === '') throw new Error('LLM: tool_call without id');
      if (tc.type !== undefined && tc.type !== 'function') throw new Error('LLM: tool_call.type is not function');
      const fn = tc.function as { name?: unknown; arguments?: unknown } | null;
      if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string' || fn.name === '') {
        throw new Error('LLM: tool_call without function.name');
      }
      if (fn.arguments !== undefined && typeof fn.arguments !== 'string') {
        throw new Error('LLM: tool_call arguments is not a string');
      }
    }
  }
  const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  if (!hasToolCalls && (content === null || content.trim() === '')) {
    throw new Error('LLM: empty response body (no content and no tool_calls)');
  }
  return {
    role: 'assistant',
    content,
    tool_calls: msg.tool_calls,
  };
}
