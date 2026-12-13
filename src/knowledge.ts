// База знаний (knowledge/): врезка контекста в промпт роли + grep-инструмент для ролей.
// Движок (engine) решает ЧТО врезать (roleBrief → списки путей context/knowledge), этот
// класс — КАК (прочитать файлы, собрать текст). В knowledge/ пишет только человек — здесь
// только чтение. Недоверенные пути (fd-knowledge из ISSUE, search) проверяются
// realpath + containment и читаются по РЕЗОЛВНУТОМУ пути (TOCTOU).
import { readFile, realpath, readdir, stat } from 'node:fs/promises';
import { join, resolve, relative, sep } from 'node:path';

/** Одно совпадение grep-поиска по knowledge. */
export interface TFdKnowledgeHit {
  file: string;
  line: number;
  text: string;
}

/** Описание host-инструмента knowledge (OpenAI-style function definition). */
export interface TFdKnowledgeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const SEARCH_TOOL: TFdKnowledgeTool = {
  name: 'searchKnowledge',
  description:
    'Поиск по базе знаний (knowledge/): подстрока по всем заметкам .md, возвращает файл, номер строки и текст совпадения.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Подстрока для поиска (регистронезависимо)' },
    },
    required: ['pattern'],
  },
};

/** Блок промпта для одного врезанного файла. */
function embedBlock(name: string, text: string): string[] {
  return [`Context from "${name}":`, '```', text, '```', ''];
}

/** Ревьювер (семейство AI.REVIEWER, включая INSTANCE) — единственная роль со структурной селекцией. */
function isReviewer(role: string): boolean {
  return role === 'AI.REVIEWER' || role.startsWith('AI.REVIEWER.');
}

/** Рекурсивный обход каталога: все .md-файлы (симлинки не преследуются). Порядок
 *  детерминирован (сортировка по имени) — иначе промпт роли нестабилен. */
async function* walkFiles(dir: string): AsyncGenerator<string> {
  const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []));
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walkFiles(p);
    } else if (e.isFile() && e.name.endsWith('.md')) {
      yield p;
    }
  }
}

export class KnowledgeService {
  private readonly root: string;
  private rootRealCache: string | null | undefined = undefined;

  constructor(root: string) {
    this.root = root;
  }

  /** realpath корня; null — knowledge недоступен (fail-closed для недоверенных чтений). */
  private async rootReal(): Promise<string | null> {
    if (this.rootRealCache === undefined) {
      this.rootRealCache = await realpath(this.root).catch(() => null);
    }
    return this.rootRealCache;
  }

  /**
   * Недоверенное резолв файла внутри knowledge: realpath + containment + это файл (не
   * каталог). Возвращает РЕЗОЛВНУТЫЙ путь (TOCTOU-safe) или null.
   */
  private async resolveInside(rel: string): Promise<string | null> {
    const rr = await this.rootReal();
    if (rr === null) return null;
    const p = resolve(this.root, rel);
    const rp = await realpath(p).catch(() => null);
    if (rp === null) return null;
    if (rp !== rr && !rp.startsWith(rr + sep)) return null;
    try {
      if (!(await stat(rp)).isFile()) return null;
    } catch {
      return null;
    }
    return rp;
  }

  /**
   * Недоверенное чтение файла внутри knowledge: realpath + containment. Читает по
   * РЕЗОЛВНУТОМУ пути. null — файла нет / путь вне корня / корень не резолвится.
   */
  async readGuarded(rel: string): Promise<string | null> {
    const rp = await this.resolveInside(rel);
    if (rp === null) return null;
    try {
      return await readFile(rp, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Доверенное чтение SPEC-биндинга (context) — обязательный минимум роли. Бросает на
   * отсутствующем/нечитаемом файле (fail-closed: роль без контрактов работать не должна).
   */
  async readRequired(rel: string): Promise<string> {
    return readFile(resolve(this.root, rel), 'utf8');
  }

  /**
   * Врезка в промпт роли, в порядке: SPEC context (fail-closed) → структурный набор
   * ревьювера (канон) → fd-knowledge (молча skip вне root). Дубли файлов не врезаются
   * дважды (context и fd-knowledge могут пересекаться со структурным набором).
   */
  async embedLines(role: string, context: string[], knowledge: string[]): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (f: string, text: string): void => {
      if (seen.has(f)) return;
      seen.add(f);
      out.push(...embedBlock(f, text));
    };
    for (const f of context) {
      let text: string;
      try {
        text = await this.readRequired(f);
      } catch {
        throw new Error(
          `SPEC context "${f}" is unreadable (${resolve(this.root, f)}): required minimum context for role ${role} is unavailable`,
        );
      }
      push(f, text);
    }
    // Структурный набор ревьювера (канон): debt/agrees/whoiam/data/common. Файлов может
    // не быть — селекция опциональна, пропуск молча (обязательность задаёт SPEC context).
    for (const f of await this.structuredSet(role)) {
      const text = await this.readGuarded(f);
      if (text !== null) push(f, text);
    }
    for (const f of knowledge) {
      const text = await this.readGuarded(f);
      if (text !== null) push(f, text);
    }
    return out;
  }

  /**
   * Структурный набор файлов для REVIEW-роли (канон: «ревьювер получает debt/agrees
   * (проект + подсистема), whoiam, data/-заметки»). Возвращает относительные пути
   * СУЩЕСТВУЮЩИХ .md; остальные роли — пустой набор (их минимум задаёт SPEC context).
   */
  async structuredSet(role: string): Promise<string[]> {
    if (!isReviewer(role)) return [];
    const rr = await this.rootReal();
    if (rr === null) return [];
    const files: string[] = [];
    for (const f of ['whoiam.md', 'debt.md', 'agrees.md']) {
      if ((await this.resolveInside(f)) !== null) files.push(f);
    }
    // common/: знание, не привязанное к подсистемам.
    for await (const abs of walkFiles(join(rr, 'common'))) files.push(relative(rr, abs));
    // subsystems/<system>/: whoiam + debt/agrees + data/*.
    const systems = (await readdir(join(rr, 'subsystems'), { withFileTypes: true }).catch(() => []));
    systems.sort((a, b) => a.name.localeCompare(b.name));
    for (const s of systems) {
      if (!s.isDirectory()) continue;
      const base = join('subsystems', s.name);
      for (const f of ['whoiam.md', 'debt.md', 'agrees.md']) {
        if ((await this.resolveInside(join(base, f))) !== null) files.push(join(base, f));
      }
      for await (const abs of walkFiles(join(rr, base, 'data'))) files.push(relative(rr, abs));
    }
    return files;
  }

  /** Grep по всем .md-заметкам knowledge (подстрока, регистронезависимо, лимит совпадений). */
  async search(pattern: string, limit = 50): Promise<TFdKnowledgeHit[]> {
    if (pattern.trim() === '') return [];
    const rr = await this.rootReal();
    if (rr === null) return [];
    const needle = pattern.toLowerCase();
    const hits: TFdKnowledgeHit[] = [];
    for await (const abs of walkFiles(rr)) {
      const text = await readFile(abs, 'utf8').catch(() => null);
      if (text === null) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: relative(rr, abs), line: i + 1, text: lines[i].trim() });
          if (hits.length >= limit) return hits;
        }
      }
    }
    return hits;
  }

  /** Инструменты knowledge для агента. */
  readonly tools: TFdKnowledgeTool[] = [SEARCH_TOOL];

  /** Вызов инструмента knowledge агентом; возвращает JSON-строку `{ok,…}` / `{ok:false,error}`. */
  async call(tool: string, args: Record<string, unknown>): Promise<string> {
    switch (tool) {
      case 'searchKnowledge': {
        const pattern = typeof args.pattern === 'string' ? args.pattern : '';
        if (pattern.trim() === '') {
          return JSON.stringify({ ok: false, error: { message: 'searchKnowledge: "pattern" (string) is required' } });
        }
        const hits = await this.search(pattern);
        return JSON.stringify({ ok: true, hits });
      }
      default:
        return JSON.stringify({ ok: false, error: { message: `unknown knowledge tool: ${tool}` } });
    }
  }
}
