// Драйвер цикла исполнения: nextStep → roleBrief → агент-роль (LLM + БД) → раздел → taskCheck → снапшот.
import { readFile, writeFile, readdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { textToStructure, HEADING_RE, openFence, isClosingFence } from 'flowdini-spec';
import type { TFdContent, TFdLevel } from 'flowdini-spec';
import {
  contentPretty,
  nextStep,
  openArcs,
  roleBrief,
  gateDue,
  taskCheck,
  level1List,
  isCrashed,
  roleCovers,
  extractDbObjects,
  validateDbObject,
  collectSnapshot,
  captureSnapshot,
  fixReference,
  acceptOf,
  isDraft,
  nowStamp,
  topicFields,
  topicAddr,
  extractLinks,
  parseAddr,
} from 'flowdini-engine';
import type { TFdSpecConfig, TFdBudgetSpec, TFdDbLookup, TFdGetDefinition, TFdDbObject } from 'flowdini-engine';
import type { TFdProviderRegistry, TFdModelRegistry, TFdRoleRegistry } from './config.js';
import { resolveModel, resolveRole, roleDbAllow } from './config.js';
import { runRole } from './agent.js';
import type { TFdDbClient, TFdDbTool } from './db.js';
import type { TFdTool } from './llm.js';
import { KnowledgeService } from './knowledge.js';
import { ingestTask } from './ingest.js';
import { makeRecorder } from './price.js';

export interface TFdRunOptions {
  taskDir: string;
  spec: TFdSpecConfig;
  provider: TFdProviderRegistry;
  model: TFdModelRegistry;
  role: TFdRoleRegistry;
  db?: TFdDbClient;
  knowledgeRoot?: string;
  connection?: string;
  maxSteps?: number;
  dryRun?: boolean;
}

export interface TFdRunResult {
  steps: number;
  stoppedFor: string | null;
  errors: string[];
  /** Некритичные замечания прогона (например, недозволенный вызов инструмента). */
  warnings: string[];
  hitMaxSteps: boolean;
  /** dry-run: тексты разделов, которые агент написал бы (не записаны в журнал). */
  drySections: string[];
  /** dry-run: недозволенные вызовы инструментов, которые агент попытался сделать. */
  dryWarnings: string[];
}

const CHAT_FILE = 'chat.md';

function nextL1Number(content: TFdContent, title: string): number {
  let max = 0;
  for (const l1 of level1List(content)) {
    if (l1.title === title && l1.idx > max) max = l1.idx;
  }
  if (max >= Number.MAX_SAFE_INTEGER) {
    throw new Error(`nextL1Number: section "${title}" reached MAX_SAFE_INTEGER — journal cannot grow further`);
  }
  return max + 1;
}

/** Null-кейс (аналитик сам пишет раздел): модель пишет `# ISSUE`/`# QUESTIONS`
 *  БЕЗ номера — номер проставляет хост, не модель (иначе парсер даст `idx: 0` и
 *  taskCheck отвергнет раздел как «заголовок без номера»). R13: пере-нумеруем и
 *  голые, и УЖЕ пронумерованные заголовки (`# ISSUE 3` → корректный номер), чтобы
 *  «с номером» из вывода модели не расходился с промптом «БЕЗ номера» и не давал
 *  коллизий; несколько одноимённых L1 получают РАЗНЫЕ последовательные номера;
 *  строки-примеры внутри fence не трогаем (грамматика spec: `openFence`/`isClosingFence`). */
export function numberL1Headers(text: string, content: TFdContent): string {
  const counters = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (fenceChar === null) {
      const open = openFence(line);
      if (open !== null) {
        fenceChar = open.char;
        fenceLen = open.len;
        out.push(line);
        continue;
      }
      const h = HEADING_RE.exec(line);
      if (h !== null && h[1].length === 1) {
        const raw = (h[2] ?? '').trim();
        const sp = raw.indexOf(' ');
        const title = sp === -1 ? raw : raw.slice(0, sp);
        if (title === 'ISSUE' || title === 'QUESTIONS') {
          const n = counters.get(title) ?? nextL1Number(content, title);
          counters.set(title, n + 1);
          out.push(`# ${title} ${n}`);
          continue;
        }
      }
      out.push(line);
    } else {
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(line);
    }
  }
  return out.join('\n');
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** R7: текст определений последнего post-change снимка (наибольшая числовая итерация
 *  в `snapshots/`, `baseline` не считается). Порядок файлов детерминирован (сортировка),
 *  каждый объект — блоком `### <file>` + текст. Нет снимков — `null`. Сбой чтения одного
 *  файла не роняет прогон (снимок — контекст ревью, не обязательный материал). */
export async function readLatestSnapshot(taskDir: string): Promise<string | null> {
  const snapsDir = join(taskDir, 'snapshots');
  const entries = await readdir(snapsDir, { withFileTypes: true }).catch(() => []);
  let latest = -1;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const n = Number(e.name);
    if (Number.isInteger(n) && n >= 1 && n > latest) latest = n;
  }
  if (latest < 1) return null;
  const dir = join(snapsDir, String(latest));
  const files = (await readdir(dir).catch(() => [])).sort();
  const parts: string[] = [];
  for (const f of files) {
    if (!f.endsWith('.sql')) continue;
    const text = await readIfExists(join(dir, f));
    if (text !== null) parts.push(`### ${f}`, text);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/** R4: заканчивается ли текст незакрытым fence (``` или ~~~). Такой журнал битый:
 *  дописанный далее раздел (включая `# CRASH`) попал бы внутрь fence и не распарсился. */
export function hasOpenFence(text: string): boolean {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of text.split('\n')) {
    if (fenceChar === null) {
      const open = openFence(line);
      if (open !== null) {
        fenceChar = open.char;
        fenceLen = open.len;
      }
    } else if (isClosingFence(line, fenceChar, fenceLen)) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return fenceChar !== null;
}

// Все OBJECT-объекты таска: живут ТОЛЬКО в issue-app.md (план), а НЕ в chat.md.
// result-app.md — отчёт о результате, не план: его OBJECT не участвуют в сверке БД
// и в снапшотах (иначе create/edit одного obj-path конфликтуют между файлами).
// Рекурсивный обход taskDir (knowledge может быть вложен); дедуп по obj-path;
// обход детерминированный (сортировка по имени), snapshots/ и скрытые каталоги пропускаем.
export async function collectTaskObjects(taskDir: string): Promise<TFdDbObject[]> {
  const seen = new Set<string>();
  const objects: TFdDbObject[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'snapshots' || e.name.startsWith('.')) continue;
        await walk(p);
      } else if (e.isFile() && e.name === 'issue-app.md') {
        const text = await readIfExists(p);
        if (text === null) continue;
        for (const o of extractDbObjects(textToStructure(text, true))) {
          if (!seen.has(o.objPath)) {
            seen.add(o.objPath);
            objects.push(o);
          }
        }
      }
    }
  }
  await walk(taskDir);
  return objects;
}

function osesLines(model: string, tools: string[], budget: TFdBudgetSpec | undefined): string {
  const parts: string[] = [`model: ${model}`];
  if (tools.length > 0) parts.push(`tools: ${tools.join(', ')}`);
  if (budget !== undefined) parts.push(`budget: ${JSON.stringify(budget)}`);
  return parts.join('\n');
}

async function buildSystemPrompt(
  role: string,
  model: string,
  tools: string[],
  budget: TFdBudgetSpec | undefined,
  context: string[],
  knowledgeFiles: string[],
  kb: KnowledgeService,
  gate: boolean,
  connection: string | null,
  language?: string,
): Promise<string> {
  const lines: string[] = [];
  lines.push(`You are the "${role}" role in a flowdini-methodology development process.`);
  lines.push('');
  lines.push('Your task is to write EXACTLY ONE next journal section (markdown) in response to the open arc. Nothing but this section: no explanations, no "here is my answer".');
  lines.push('');
  lines.push('Your axes:');
  lines.push(osesLines(model, tools, budget));
  lines.push('');
  // Врезка контекста: SPEC-биндинги (доверенный минимум роли, fail-closed) + fd-knowledge
  // (пользовательский ввод из ISSUE — читается только внутри knowledgeRoot). Чтение и
  // проверка доступа — в KnowledgeService.
  lines.push(...(await kb.embedLines(role, context, knowledgeFiles)));
  lines.push('Section format rules (strict):');
  lines.push('1. L1 heading: `# {SECTION} {N}` (with a number). BUT if the host did not give you a specific section and number (free move), write the heading WITHOUT a number — `# {SECTION}`; the host will stamp the correct number.');
  lines.push('2. Properties — on ONE line right under the heading, in order `fd-from`, `fd-createdAt`, `fd-to`, `fd-reply`.');
  lines.push('3. After the properties line — a blank line, then the section body.');
  lines.push(`4. Body — to the point, in "${language ?? 'ru'}".`);
  lines.push('5. Nested headings (`##`) — ALWAYS with a number: `## NAME N`. A heading without a number is a validation error — the section will be rejected. If subsections are not needed, write the body as plain paragraphs/lists, without `##`.');
  if (gate) {
    lines.push('6. REQUIRED: the first nested heading of this section must be `## Q N` (with a number, like other nested headings) addressed to HUMAN.CODER — a question whether to continue the iteration. This is the gate.');
  }
  lines.push('');
  if (connection !== null) {
    lines.push(`Database connection — "${connection}" (in-process; the \`connection\` argument is not passed to tools).`);
  }
  // Права роли — производные от allowlist инструментов (fd.role.yaml: db.allow-tool),
  // а не отдельного конфига: execSql теперь без ограничений, поэтому граница
  // «что роли можно» держится этой инструкцией, а не техническим фильтром.
  if (tools.includes('execSql')) {
    lines.push('You may only edit procedures, functions and views (PROC/FUNC/VIEW). Do not touch table DDL or data changes.');
  } else {
    lines.push('Database access is read-only (getDdl / describeTable / listTables / listViews / listRoutines). Do not modify database objects.');
  }
  return lines.join('\n');
}

export { nowStamp };

/** L1-заголовок раздела, который проставляет ХОСТ (не LLM), по канону:
 *  - `CODE` — заголовок + свойства (`fd-from`, `fd-createdAt`, `fd-to:: AI.REVIEWER`, `fd-reply`);
 *  - `REVIEW` — заголовок + `fd-from`/`fd-createdAt`/`fd-reply` (детерминированно закрывает
 *    ВСЕ открытые дуги CODE/FIX → AI.REVIEWER списком `fd-reply`; подзаголовки
 *    `## BUG/RISK/OTHER` — отдельно);
 *  - `FIX` — заголовок-контейнер без свойств (свойства на вложенных `##`);
 *  - `null` (аналитик сам решает) — пусто: хост не знает раздела, LLM пишет всё.
 *  `now` — источник времени (инъекция для тестов). */
export function stampHeader(
  section: string | null,
  role: string,
  l1Number: number,
  arcAddrs: string[],
  now: () => Date = () => new Date(),
): string {
  if (section === null) return '';
  const head = `# ${section} ${l1Number}`;
  const replies = arcAddrs.map((a) => `[[#${a}]]`).join(' ');
  if (section === 'CODE') {
    return `${head}\n[fd-from:: ${role}] [fd-createdAt:: ${nowStamp(now)}] [fd-to:: AI.REVIEWER] [fd-reply:: ${replies}]\n\n`;
  }
  if (section === 'REVIEW') {
    // REVIEW закрывает ВСЕ дуги CODE/FIX → AI.REVIEWER детерминированно (fd-from + fd-reply):
    // иначе «замечаний нет» оставляет дугу открытой и nextStep зацикливает REVIEW; а
    // item-FIX (N разделов) порождал бы N микро-REVIEW и ранний гейт reviewLimit.
    return `${head}\n[fd-from:: ${role}] [fd-createdAt:: ${nowStamp(now)}] [fd-reply:: ${replies}]\n\n`;
  }
  return `${head}\n\n`;
}

/**
 * Пост-обработка секции от LLM: ХОСТ перезаписывает детерминированные свойства
 * `fd-from` (= роль) и `fd-createdAt` (= now) на каждом топике-сообщении
 * (есть тело или `fd-from`/`fd-to`/`fd-reply`). `fd-to`/`fd-reply` (зависят от
 * контента/домена) остаются как написал LLM. Возвращает каноничный текст
 * секции через `contentPretty` движка.
 */
export function stampRoleFields(
  text: string,
  role: string,
  now: () => Date = () => new Date(),
): string {
  if (text.trim() === '') return text;
  const content = textToStructure(text, true);
  for (const item of content.itemList) {
    const t = item.topic;
    const isMessage =
      item.text !== null ||
      t.inlineList.some((f) => f.param === 'fd-from' || f.param === 'fd-to' || f.param === 'fd-reply');
    if (!isMessage) continue;
    t.inlineList = t.inlineList.filter(
      (f) => f.source !== 'topic' || (f.param !== 'fd-from' && f.param !== 'fd-createdAt'),
    );
    t.inlineList.push({ param: 'fd-from', valueList: [role], source: 'topic' });
    t.inlineList.push({ param: 'fd-createdAt', valueList: [nowStamp(now)], source: 'topic' });
  }
  return contentPretty(content, now);
}

/** Хост-штамповка QUESTIONS. Модель пишет только текст вопросов; свойства — за хостом.
 *  Адресат каждого `## Q n`: маркер `[fd-domain:: business|technical|general]` от модели —
 *  МЯГКАЯ подсказка (модель может его не писать); хост валидирует значение и маппит
 *  в `fd-to` (business → HUMAN.ANALYST, technical → HUMAN.CODER, general → HUMAN.GENERAL).
 *  Невалидный/отсутствующий маркер → general (HUMAN.GENERAL), НЕ ошибка — правило хоста
 *  «непонятно кому → general» важнее попытки угадать. Хост перезаписывает
 *  fd-from/fd-createdAt и вычищает всё лишнее, что модель написала на `## Q n`
 *  (fd-domain/fd-to/fd-from/fd-createdAt — в т.ч. недопустимый адресат AI.WRITER/HUMAN.*).
 *  L1-контейнер: вычищает fd-to (адресат не на контейнере) и ставит каноничный
 *  fd-reply на входную дугу (`replyAddr`) — модель пишет его ненадёжно («ISSUE 1» без [[#]]).
 *  Fail-closed только на СТРУКТУРЕ (не-`## Q n` подзаголовок, QUESTIONS без вопросов) —
 *  её хост не починит без LLM. `## Q n` внутри REVIEW (гейт) сюда не попадает. */
export function stampQuestions(
  text: string,
  role: string,
  now: () => Date = () => new Date(),
  replyAddr?: string,
): { text: string; errors: string[] } {
  if (text.trim() === '') return { text, errors: [] };
  const content = textToStructure(text, true);
  const errors: string[] = [];
  const domainToRole: Record<string, string> = {
    business: 'HUMAN.ANALYST',
    technical: 'HUMAN.CODER',
    general: 'HUMAN.GENERAL',
  };
  const validDomains = new Set(Object.keys(domainToRole));
  let sawQuestionsL1 = false;
  let sawSubsection = false;
  for (const item of content.itemList) {
    const t = item.topic;
    if (t.level1?.title !== 'QUESTIONS') continue;
    if (t.level2 === null) {
      sawQuestionsL1 = true;
      // L1-контейнер: fd-to не нужен (адресат живёт на `## Q n`), fd-domain — маркер.
      t.inlineList = t.inlineList.filter(
        (f) => f.source !== 'topic' || !['fd-to', 'fd-domain'].includes(f.param),
      );
      // fd-reply на входную дугу ставит хост: модель пишет «ISSUE 1» вместо [[#ISSUE 1]].
      if (replyAddr !== undefined) {
        t.inlineList = t.inlineList.filter((f) => f.source !== 'topic' || f.param !== 'fd-reply');
        t.inlineList.push({ param: 'fd-reply', valueList: [`[[#${replyAddr}]]`], source: 'topic' });
      }
      continue;
    }
    sawSubsection = true;
    // Подзаголовок внутри QUESTIONS: канон допускает только `## Q n`.
    if (t.level2.title !== 'Q') {
      errors.push(
        `QUESTIONS ${t.level1.idx}: subsection "## ${t.level2.title} ${t.level2.idx}" is not a question "## Q n" (each question must be its own ## Q n)`,
      );
      continue;
    }
    const domainField = t.inlineList.filter((f) => f.source === 'topic' && f.param === 'fd-domain');
    const val = domainField.length > 0 ? (domainField[domainField.length - 1].valueList[0] ?? '') : '';
    const domain = validDomains.has(val) ? val : 'general';
    // Хост перезаписывает свойства: адресат — по валидированной подсказке (иначе general),
    // fd-from/fd-createdAt — от хоста. Написанное моделью вычищаем.
    t.inlineList = t.inlineList.filter(
      (f) => f.source !== 'topic' || !['fd-from', 'fd-createdAt', 'fd-to', 'fd-domain'].includes(f.param),
    );
    t.inlineList.push({ param: 'fd-from', valueList: [role], source: 'topic' });
    t.inlineList.push({ param: 'fd-createdAt', valueList: [nowStamp(now)], source: 'topic' });
    t.inlineList.push({ param: 'fd-to', valueList: [domainToRole[domain]], source: 'topic' });
  }
  if (sawQuestionsL1 && !sawSubsection) {
    errors.push('QUESTIONS: section has no "## Q n" subsections (each question must be its own ## Q n)');
  }
  return { text: contentPretty(content, now), errors };
}

/**
 * Хост-заготовка раздела ответов (настройка `spec.answers-skeleton`): после
 * QUESTIONS хост детерминированно дописывает `# ANSWERS n` с пустым `## A k`
 * под каждый вопрос — `fd-from` = адресат вопроса (`fd-to` вопроса),
 * `fd-createdAt` = now, `fd-to:: AI.ANALYST` (ответ уходит аналитику на разбор —
 * иначе дуга `ANSWERS n#A m → AI.ANALYST` не откроется и аналитик не разберёт
 * ответ), `fd-reply` на вопрос, `fd-state:: draft` (черновик: машина состояний
 * его игнорирует). Человек дописывает тело и снимает `fd-state:: draft`.
 * Не QUESTIONS / нет вопросов → `null`.
 */
export function answersSkeleton(sectionText: string, content: TFdContent, now: () => Date): string | null {
  const parsed = textToStructure(sectionText, true);
  const l1s = level1List(parsed);
  if (l1s.length !== 1 || l1s[0].title !== 'QUESTIONS') return null;
  const qIdx = l1s[0].idx;
  const questions = parsed.itemList.filter(
    (it) =>
      it.topic.level1?.title === 'QUESTIONS' &&
      it.topic.level2?.title === 'Q' &&
      it.topic.level3 === null,
  );
  if (questions.length === 0) return null;
  const aIdx = nextL1Number(content, 'ANSWERS');
  const parts: string[] = [`# ANSWERS ${aIdx}`, ''];
  for (const it of questions) {
    const n = it.topic.level2!.idx;
    const to = it.topic.inlineList.filter((f) => f.param === 'fd-to').flatMap((f) => f.valueList);
    const from = to.length > 0 ? to[to.length - 1] : 'HUMAN.GENERAL';
    parts.push(`## A ${n}`);
    parts.push(`[fd-from:: ${from}] [fd-createdAt:: ${nowStamp(now)}] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS ${qIdx}#Q ${n}]]] [fd-state:: draft]`);
    parts.push('');
  }
  return parts.join('\n');
}

/** Все подзаголовки L1-раздела `ANSWERS` — черновики (хост-заготовка). */
function answersAreDraft(content: TFdContent, l1: TFdLevel): boolean {
  const subs = content.itemList.filter(
    (it) => it.topic.level1?.title === l1.title && it.topic.level1.idx === l1.idx && it.topic.level2 !== null,
  );
  return subs.length > 0 && subs.every((it) => isDraft(it.topic));
}

/** FIX-раздел в режиме `fixMode: item`: ХОСТ формирует подзаголовок `## {ИМЯ} {N}`
 *  и все свойства (`fd-from`=роль, `fd-createdAt`=now, `fd-to:: AI.REVIEWER`,
 *  `fd-reply:: [[#<дуга>]]`) по адресу дуги; модель пишет только тело фикса.
 *  Для дуги без подзаголовка (в FIX не бывает) — fallback на `stampRoleFields`. */
export function stampFixItem(
  body: string,
  role: string,
  l1Number: number,
  arcAddr: string,
  now: () => Date = () => new Date(),
): string {
  const l2 = arcAddr.split('#')[1];
  let inner: string;
  if (l2 !== undefined && l2.trim() !== '') {
    const props = `[fd-from:: ${role}] [fd-createdAt:: ${nowStamp(now)}] [fd-to:: AI.REVIEWER] [fd-reply:: [[#${arcAddr}]]]`;
    inner = `## ${l2}\n${props}\n\n${body.trim()}`;
  } else {
    // R10: L1-дуга без подзаголовка — полный ответ прямо в FIX-контейнер (с fd-reply),
    // иначе входная дуга останется открытой и тот же FIX повторится следующим шагом.
    const props = `[fd-from:: ${role}] [fd-createdAt:: ${nowStamp(now)}] [fd-to:: AI.REVIEWER] [fd-reply:: [[#${arcAddr}]]]`;
    inner = `${props}\n\n${body.trim()}`;
  }
  return `${stampHeader('FIX', role, l1Number, [arcAddr], now)}${inner}`;
}

/** Длина тильда-fence для CRASH: строго длиннее любой серии `~` в ограждаемом
 *  тексте — иначе `~~~` (или длиннее) внутри ответа модели преждевременно закроет
 *  внешнюю ограду и часть сырого ответа снова попадёт в индексацию журнала. */
function crashFence(...parts: string[]): string {
  let maxRun = 0;
  for (const p of parts) {
    for (const m of p.matchAll(/~+/g)) {
      if (m[0].length > maxRun) maxRun = m[0].length;
    }
  }
  return '~'.repeat(Math.max(3, maxRun + 1));
}

/** Терминальный маркер аварии `# CRASH 1` (без свойств, хост не притворяется ролью):
 *  ошибки + сырой ответ AI. Обе части — в тильда-fence адаптивной длины: `taskCheck`
 *  не проверяет ссылки внутри fence (`stripFences`), а `~` не конфликтует с ```-блоками
 *  SQL, которые AI пишет в CODE/FIX. */
export function buildCrash(errors: string[], rawAnswer?: string): string {
  const out = [
    '# CRASH 1',
    '',
    'Process stopped due to an unexpected error. Investigate, fix, delete this section and restart.',
  ];
  const body = rawAnswer !== undefined && rawAnswer.trim() !== '' ? rawAnswer.trimEnd() : '';
  const fence = crashFence(...errors, body);
  if (errors.length > 0) {
    out.push('', 'Errors:', '', fence, ...errors, fence);
  }
  if (body !== '') {
    out.push('', 'AI response that caused the errors:', '', fence, body, fence);
  }
  return out.join('\n');
}

/** Записать `# CRASH` в журнал атомарно (через `.tmp`). Единый путь для хост-ошибок,
 *  останавливающих шаг (сбой роли, генерация ТЗ, валидация плана против БД, baseline):
 *  факт падения должен быть виден в chat.md, а не только в консольном `errors`. */
async function writeCrash(chatPath: string, journal: string, errors: string[]): Promise<void> {
  const tmpPath = `${chatPath}.tmp`;
  await writeFile(tmpPath, `${journal.trimEnd()}\n\n${buildCrash(errors)}\n`);
  await rename(tmpPath, chatPath);
}

/** Записать детерминированный нетерминальный раздел хоста (вопросы человеку при
 *  не-fatal ошибке сверки плана с БД) атомарно. Отличие от writeCrash: раздел НЕ
 *  терминальный — следующий шаг читает его как обычную дугу и ждёт ответа человека. */
async function writeHostSection(chatPath: string, journal: string, sectionText: string): Promise<void> {
  const tmpPath = `${chatPath}.tmp`;
  await writeFile(tmpPath, `${journal.trimEnd()}\n\n${sectionText.trim()}\n`);
  await rename(tmpPath, chatPath);
}

/** Убрать L1-заголовки (`# …`) из ответа модели вне ```/~~~ fence. Для non-null секций
 *  (CODE/REVIEW/FIX) L1 проставляет хост: `# ISSUE 7` в теле модели — инъекция, которая
 *  иначе стала бы настоящим топиком и открыла дуги. Грамматика — та же, что в spec
 *  (`HEADING_RE`/`openFence`/`isClosingFence`): заголовок = 0–3 пробела + `#` (один),
 *  fence открывается/закрывается по символу И длине маркера. `##`/`###` оставляем
 *  (их в REVIEW/bulk-FIX пишет сама модель; в CODE/item-FIX ловит `hasHeadings`). */
export function stripL1Headers(text: string): string {
  const lines = text.split('\n');
  let fenceChar: string | null = null;
  let fenceLen = 0;
  const out: string[] = [];
  for (const line of lines) {
    if (fenceChar === null) {
      const open = openFence(line);
      if (open !== null) {
        fenceChar = open.char;
        fenceLen = open.len;
        out.push(line);
        continue;
      }
      const h = HEADING_RE.exec(line);
      if (h !== null && h[1].length === 1) {
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(line);
    }
  }
  return out.join('\n');
}

/** Остался ли заголовок любого уровня (`#`/`##`/`###`) вне fence. Для CODE и item-FIX
 *  тела заголовков быть не должно: их проставляет хост, а L2/L3 из прозы модели стали
 *  бы подтопиками и подделали маршрут дуг. */
export function hasHeadings(text: string): boolean {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of text.split('\n')) {
    if (fenceChar === null) {
      const open = openFence(line);
      if (open !== null) {
        fenceChar = open.char;
        fenceLen = open.len;
        continue;
      }
      if (HEADING_RE.test(line)) return true;
    } else if (isClosingFence(line, fenceChar, fenceLen)) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return false;
}

/** Канон оформления QUESTIONS для LLM (null-кейс): каждый вопрос — отдельный
 *  `## Q N`; все свойства проставляет ХОСТ — модель их не пишет. Домен она может
 *  ПОДСКАЗАТЬ маркером `[fd-domain:: …]` (мягкая подсказка), но хост её валидирует:
 *  невалидная/отсутствующая → general (HUMAN.GENERAL). */
const QUESTIONS_PROMPT =
  'If you write QUESTIONS (questions to a human): each question is a SEPARATE subsection `## Q N` (with a number). Do NOT write properties — the host stamps them: on `## Q N` that is `fd-from`/`fd-createdAt`/`fd-to`, and on the `# QUESTIONS` container also `fd-reply` (pointing at the arc you are answering). You may (optionally) hint the question domain with a property line `[fd-domain:: business|technical|general]` on `## Q N`: business — business logic/requirements, technical — DB schema/types/requisites, general — unclear whom to address. If the hint is invalid or missing — the host addresses it to HUMAN.GENERAL itself.';

/** В свободном ходе (аналитик сам выбирает раздел) допустимы ТОЛЬКО два L1-типа.
 *  Любой иной заголовок (DECISION, RESULT, NOTES и т.п.) — ошибка валидации и CRASH. */
const FREE_MOVE_TYPES =
  'Valid L1 headings for this move are ONLY `# ISSUE` or `# QUESTIONS`. No other section types exist — never invent headings like `# DECISION`, `# RESULT`, `# NOTES`; any other heading is a validation error and the run crashes. To hand the task over to the coder write `# ISSUE` with `fd-to:: AI.CODER`; to ask the human write `# QUESTIONS`. If several of your arcs (answers) are open, close ALL of them: list every open `#ANSWERS n#A m` in `fd-reply`.';

/** Доп. контекст промпта хода (per-item FIX). */
export interface TFdPromptOpts {
  /** `fixMode` из SPEC: `item` (по умолчанию) — один FIX на замечание (хост формирует заголовок/свойства); `bulk` — один FIX на все замечания. */
  fixMode?: 'bulk' | 'item';
  /** Текст справки (предыдущие пункты REVIEW + фиксы) при `fixMode: item`. */
  fixReference?: string;
  /** Детерминированный accept-статус дуги-ответа человека (`ANSWERS n#A m`):
   *  `true` — ответ ровно `+`; `false` — иной ответ. `undefined` — дуга не ответ человека. */
  acceptAnswer?: boolean;
  /** R7: текст актуального post-change снимка БД — контекст для REVIEW. */
  snapshotText?: string;
  /** R9: адреса дуг, которые закрывает заголовок REVIEW (все, что ревьюер обязан проверить). */
  reviewAddrs?: string[];
}

export function buildUserPrompt(
  role: string,
  journal: string,
  section: string | null,
  arcAddr: string,
  l1Number: number,
  opts?: TFdPromptOpts,
): string {
  const lines: string[] = [];
  lines.push('Task journal (chat.md):');
  lines.push('---');
  lines.push(journal);
  lines.push('---');
  lines.push('');
  if (section === 'FIX' && opts?.fixMode !== 'item') {
    lines.push(`Next move: role "${role}" answers ALL open findings of review "${arcAddr.split('#')[0]}" at once (one section for all findings), not a single arc.`);
  } else {
    lines.push(`Next move: role "${role}" answers the arc "${arcAddr}".`);
  }
  if (section !== null) {
    lines.push(`The L1 heading "# ${section} ${l1Number}" and its properties are stamped by the host — do NOT write them, start directly with the content.`);
    if (section === 'CODE') {
      lines.push('Write only the section body (plain paragraphs/lists, no headings).');
    } else if (section === 'FIX') {
      if (opts?.fixMode === 'item') {
        lines.push('Write only the fix body for THIS one finding (plain paragraphs/lists, no "## …" heading and no properties). The "## {NAME} N" heading and all properties (`fd-from`/`fd-createdAt`/`fd-to:: AI.REVIEWER`/`fd-reply`) will be stamped by the host.');
      } else {
        lines.push('Write nested headings: for each review finding — "## {NAME} N" (same BUG/RISK/OTHER and number as in the review) with a body and properties `[fd-to:: AI.REVIEWER] [fd-reply:: [[#<review item>]]]`. Do NOT write `fd-from`/`fd-createdAt` — the host stamps them.');
      }
      if (opts?.fixReference !== undefined && opts.fixReference.trim() !== '') {
        lines.push('');
        lines.push('Reference — previous items of this review and your replies to them (context, NOT a task; these items are already closed, do not touch them):');
        lines.push('---');
        lines.push(opts.fixReference);
        lines.push('---');
      }
    } else if (section === 'REVIEW') {
      lines.push(`If you found findings — for each one a nested "## BUG N"/"## RISK N"/"## OTHER N" (only new ones, do not repeat already closed ones) with a body and properties \`[fd-to:: AI.CODER.SENIOR] [fd-reply:: [[#${arcAddr}]]]\`. Do NOT write fd-from/fd-createdAt — the host stamps them. If there are no findings — briefly "no findings" without fd-to (the human then decides: DONE or a new ISSUE).`);
      lines.push('Report only substantive defects: incorrect behavior, wrong results, broken constraints, correctness/security issues. Do NOT report marginal remarks — style, naming, formatting, wording, "nice-to-have" suggestions, or anything that does not affect correctness or stated requirements.');
      if (opts?.reviewAddrs !== undefined && opts.reviewAddrs.length > 1) {
        lines.push(`This REVIEW closes several arcs to the reviewer. Check ALL input objects along these arcs (${opts.reviewAddrs.map((a) => '"' + a + '"').join(', ')}) — findings may be grouped, but no arc may be left without a verdict.`);
      }
      if (opts?.snapshotText !== undefined && opts.snapshotText.trim() !== '') {
        lines.push('');
        lines.push('Current DB snapshot (post-change, after the latest CODE/FIX) — review exactly its content:');
        lines.push('---');
        lines.push(opts.snapshotText);
        lines.push('---');
      }
    }
  } else if (opts?.acceptAnswer !== undefined) {
    // Разбор ответа человека на вопрос (accept-политика канона): accept — только ровно `+`.
    if (opts.acceptAnswer) {
      lines.push('The human answer on this arc is exactly `+` (deterministic accept). Pass the task forward — write `# ISSUE` with `fd-to:: AI.CODER` (the host takes it from here). Do not ask again.');
    } else {
      lines.push('The human answer on this arc is NOT `+`. Process it: "remarks resolved" / "замечания устранены" (the human has fixed the spec) → pass forward (`# ISSUE` with `fd-to:: AI.CODER`); other remarks/edits → a new QUESTIONS iteration; actual agreement ("yes", "ok") → pass forward; rejection → QUESTIONS to the human (restate the rejection; the human sets DONE themselves or gives a new ISSUE). Accept is only exactly `+`.');
    }
    lines.push('Write the section and the fd-to/fd-reply properties (on answer arcs) yourself; do NOT write fd-from/fd-createdAt — the host stamps them.');
    lines.push(QUESTIONS_PROMPT);
    lines.push(FREE_MOVE_TYPES);
  } else {
    lines.push('Choose the section yourself (ISSUE → QUESTIONS or pass the ISSUE forward). Write the section heading WITHOUT a number (the host stamps the number) and the fd-to/fd-reply properties (on the arc); do NOT write fd-from/fd-createdAt — the host stamps them.');
    lines.push(QUESTIONS_PROMPT);
    lines.push(FREE_MOVE_TYPES);
  }
  return lines.join('\n');
}

export function isNotFoundError(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e);
  // Только маркер not_found из makeGetDefinition (объект отсутствует).
  // Широкие «not found»/«does not exist» ловили бы «database … does not exist» и
  // «connection not found», выдавая сбой подключения за отсутствие объекта.
  return /not_found|не найден/i.test(msg);
}

const DB_KINDS = ['procedure', 'function', 'view'] as const;

/** obj-path: `schema.name` или `db.schema.name` — БД задаёт `connection`, берём последние
 *  две части (schema, name). Префикс из 1+ сегментов (имя БД) обязан совпадать с
 *  `connection`: иначе объект адресован не в ту базу. */
function splitObjPath(objPath: string): { name: string; schema: string | undefined; dbPrefix: string | undefined } {
  const parts = objPath.split('.');
  return {
    name: parts[parts.length - 1],
    schema: parts.length >= 2 ? parts[parts.length - 2] : undefined,
    dbPrefix: parts.length >= 3 ? parts.slice(0, parts.length - 2).join('.') : undefined,
  };
}

/** Один вызов `getDdl` по одному objectType.
 * `notfound` — ok:true с пустым definitions (не этот тип) или not_found;
 * `okfalse` — ok:false/нет ok (сбой JSON, не «объекта нет»);
 * `{ definitions }` — найден. Сбой сети/прав пробрасывается. */
type TProbe = 'notfound' | 'okfalse' | { definitions: Array<{ definition?: string }> };

async function probeDefinition(
  db: TFdDbClient,
  name: string,
  schema: string | undefined,
  kind: string,
): Promise<TProbe> {
  const res = await db.meta.getDdl({
    name,
    objectType: kind as 'view' | 'procedure' | 'function' | 'trigger',
    ...(schema !== undefined ? { schema } : {}),
  });
  if (!res.ok) return 'okfalse';
  // `ok:true` с пустым result — объект этого типа не найден.
  if (res.result.length === 0) return 'notfound';
  return { definitions: res.result.map((d: { definition: string | null }) => ({ definition: d.definition ?? undefined })) };
}

export function makeLookup(db: TFdDbClient, connection: string): TFdDbLookup {
  return async (objPath: string) => {
    const { name, schema, dbPrefix } = splitObjPath(objPath);
    if (dbPrefix !== undefined && dbPrefix !== connection) {
      return { exists: null, kind: null, reason: `obj-path ${objPath}: database "${dbPrefix}" does not match connection "${connection}"` };
    }
    for (const kind of DB_KINDS) {
      let probe: TProbe;
      try {
        probe = await probeDefinition(db, name, schema, kind);
      } catch {
        return { exists: null, kind: null }; // сбой соединения/доступа
      }
      if (probe === 'notfound') continue;
      if (probe === 'okfalse') return { exists: null, kind: null }; // сбой JSON, не «нет»
      return { exists: true, kind };
    }
    return { exists: false, kind: null };
  };
}

export function makeGetDefinition(db: TFdDbClient, connection: string): TFdGetDefinition {
  return async (objPath: string) => {
    const { name, schema, dbPrefix } = splitObjPath(objPath);
    if (dbPrefix !== undefined && dbPrefix !== connection) {
      throw new Error(`obj-path ${objPath}: database "${dbPrefix}" does not match connection "${connection}"`);
    }
    for (const kind of DB_KINDS) {
      const probe = await probeDefinition(db, name, schema, kind);
      if (probe === 'notfound') continue;
      if (probe === 'okfalse') {
        throw new Error(`getDdl: ${objPath}: ok:false (failure, not "not found")`);
      }
      const definition = probe.definitions[0].definition;
      if (definition === undefined || definition.trim() === '') {
        throw new Error(`getDdl: ${objPath}: empty definition`);
      }
      return definition;
    }
    throw new Error(`object ${objPath} not_found (neither procedure/function/view)`);
  };
}

/** Снять определения для снапшота через движок (`collectSnapshot` с onError):
 * объект отсутствует → «объекта нет в БД»; сбой БД → отдельная ошибка с текстом.
 * Прогон не роняем. Различение not_found/сбой — по маркеру not_found. */
export function snapshotDefinitions(
  objects: TFdDbObject[],
  getDefinition: TFdGetDefinition,
  errors: string[],
): Promise<Array<{ objPath: string; definition: string }>> {
  return collectSnapshot(objects, getDefinition, {
    onError: (objPath, e) => {
      errors.push(
        isNotFoundError(e)
          ? `snapshot: ${objPath}: object not in DB`
          : `snapshot: ${objPath}: ${String((e as Error)?.message ?? e)}`,
      );
    },
  });
}

function roleTools(names: string[], role: string, db?: TFdDbClient): TFdDbTool[] | undefined {
  if (names.length === 0) return undefined;
  if (db === undefined) {
    throw new Error(`role ${role} requires tools ${names.join(', ')}, but no DB client is set`);
  }
  const available = new Set(db.tools.map((t) => t.name));
  const missing = names.filter((n) => !available.has(n));
  if (missing.length > 0) {
    throw new Error(`role ${role}: tools unavailable from DB: ${missing.join(', ')}`);
  }
  return db.tools.filter((t) => names.includes(t.name));
}

/**
 * Валидация «кандидата-инструмента» против allowlist роли — единая точка и для
 * обычного прогона, и для dry-run (тот же вердикт, меняется только исполнение).
 */
export function toolCallVerdict(
  name: string,
  allowed: ReadonlySet<string>,
  dryRun: boolean,
): 'execute' | 'skip' | 'forbid' {
  if (!allowed.has(name)) return 'forbid';
  if (dryRun && name === 'execSql') return 'skip';
  return 'execute';
}

/** По завершении таска (DONE) собрать заметки-кандидаты в knowledge (человек мержит руками). */
async function generateKnowledgeCandidates(
  roleCfg: TFdRoleRegistry,
  providerCfg: TFdProviderRegistry,
  modelCfg: TFdModelRegistry,
  taskDir: string,
  journal: string,
  warnings: string[],
): Promise<void> {
  const model = resolveRole(roleCfg, 'AI.ANALYST')?.model;
  if (model === undefined) return; // роль не настроена — пропускаем
  const provider = resolveModel(providerCfg, modelCfg, model);
  if (provider === null) return;
  const system = [
    'You are AI.ANALYST in the flowdini methodology.',
    'From the task journal, collect candidate notes for the long-term knowledge base (knowledge): facts, decisions, domain subtleties and reasons behind decisions worth keeping separately from the code.',
    'Format: each note is a heading `## {topic}` and 1–4 lines of text. No preamble. If there is nothing worth saving — return exactly `(пусто)`.',
  ].join('\n');
  const user = `Task journal (chat.md):\n---\n${journal}\n---`;
  const text = await runRole({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.vendorModel,
    system,
    user,
    onUsage: makeRecorder(taskDir, 'AI.ANALYST', model, (m) => warnings.push(`price.csv: ${m}`)),
  });
  const trimmed = text.trim();
  const target = join(taskDir, 'knowledge-candidates.md');
  const tmp = `${target}.tmp`;
  await writeFile(tmp, trimmed === '(пусто)' ? '' : trimmed + '\n');
  await rename(tmp, target);
}

/** AI.WRITER: из сырья (issue-draft.md + docx/xlsx/pdf/картинки) собрать первичный
 *  вход журнала — chat.md с `# ISSUE 1` (AI.WRITER → AI.ANALYST). Без БД; тело
 *  постановки пишет модель, заголовок и свойства — движок. */
async function runWriter(
  roleCfg: TFdRoleRegistry,
  providerCfg: TFdProviderRegistry,
  modelCfg: TFdModelRegistry,
  taskDir: string,
  warnings: string[],
): Promise<string> {
  const model = resolveRole(roleCfg, 'AI.WRITER')?.model;
  if (model === undefined) {
    throw new Error('role AI.WRITER: no model set in fd.role.yaml (needed to create chat.md from issue-draft.md)');
  }
  const provider = resolveModel(providerCfg, modelCfg, model);
  if (provider === null) {
    throw new Error(`role AI.WRITER: model ${model} is not bound to any provider`);
  }
  const raw = await ingestTask(taskDir);
  warnings.push(...raw.warnings);
  const system = [
    'You are AI.WRITER in the flowdini methodology (the "raw-material absorber" role).',
    'From the collected task raw material, compose the initial statement for the analyst: restate the essence fully and accurately, keep every detail and requirement from the raw material (names, entities, rules, mentioned tables/fields).',
    'Return ONLY the statement body: plain text (paragraphs, `-`/`1.` lists), WITHOUT any markdown headings (`#`, `##`, `###`) and without `[fd-...]` property lines — the `# ISSUE 1` heading and properties will be added by the engine.',
    'Do not ask clarifying questions and do not analyze — that is the analyst\'s job on the next step.',
  ].join('\n');
  const user = `Task raw material (issue-draft.md + extracted docx/xlsx/pdf/images):\n---\n${raw.text || '(no raw material)'}\n---`;
  const body = await runRole({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.vendorModel,
    system,
    user,
    onUsage: makeRecorder(taskDir, 'AI.WRITER', model, (m) => warnings.push(`price.csv: ${m}`)),
  });
  // Хост-защита: в теле ISSUE не должно быть markdown-заголовков (taskCheck считает
  // L2-заголовок без номера ошибкой). Модель может вставить их вопреки промпту —
  // схлопываем маркер `#` в жирный текст, не теряя содержимое.
  const cleanBody = body
    .split('\n')
    .map((ln) => {
      const m = ln.match(/^(#{1,6})\s+(.+?)\s*$/);
      return m ? `**${m[2]}**` : ln;
    })
    .join('\n');
  const createdAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return `# ISSUE 1\n[fd-from:: AI.WRITER] [fd-createdAt:: ${createdAt}] [fd-to:: AI.ANALYST]\n\n${cleanBody.trim()}\n`;
}

// === Канон перехода к разработке: два ТЗ-артефакта + подтверждение человеком ===
// Когда аналитик готов передать задачу кодеру, хост детерминированно генерирует два
// файла-артефакта (issue-dom.md — бизнес-ТЗ, issue-app.md — техТЗ с `## OBJECT n`),
// затем задаёт человеку два вопроса-подтверждения. Передача кодеру (`# ISSUE` →
// AI.CODER) допустима ТОЛЬКО после `+` на оба вопроса — ISSUE со ссылками
// [[issue-dom]]/[[issue-app]] пишет сам хост (без LLM).

const DOM_FILE = 'issue-dom.md';
const APP_FILE = 'issue-app.md';
/** Вопрос-подтверждение ссылается на файл ТЗ — это и есть его маркер. */
const CONFIRM_LINK_RE = /\[\[issue-(?:dom|app)\]\]/;

function specsExist(taskDir: string): boolean {
  return existsSync(join(taskDir, DOM_FILE)) && existsSync(join(taskDir, APP_FILE));
}

/** Адреса `## Q n` ПОСЛЕДНЕГО блока QUESTIONS, чей текст ссылается на файлы ТЗ
 *  (вопросы-подтверждения). Исторические подтверждения (отказ → новая итерация)
 *  уже закрыты и не должны влиять на гейт — иначе один старый не-`+` ответ
 *  навсегда заблокировал бы передачу кодеру. */
export function confirmationQuestionAddrs(content: TFdContent): string[] {
  let currentBlock: string[] = [];
  let lastBlock: string[] = [];
  for (const item of content.itemList) {
    const l1 = item.topic.level1;
    const l2 = item.topic.level2;
    if (l1 !== null && l1.title === 'QUESTIONS' && item.topic.level2 === null) {
      if (currentBlock.length > 0) lastBlock = currentBlock;
      currentBlock = [];
      continue;
    }
    if (l1 === null || l1.title !== 'QUESTIONS' || l2 === null || l2.title !== 'Q') continue;
    if (item.text !== null && CONFIRM_LINK_RE.test(item.text)) currentBlock.push(topicAddr(item.topic));
  }
  if (currentBlock.length > 0) lastBlock = currentBlock;
  return lastBlock;
}

/** Адрес `## A m` ответа человека на вопрос `qAddr` (`QUESTIONS n#Q k`), либо null. */
export function answerAddrFor(content: TFdContent, qAddr: string): string | null {
  for (const item of content.itemList) {
    const l1 = item.topic.level1;
    if (l1 === null || l1.title !== 'ANSWERS') continue;
    const l2 = item.topic.level2;
    if (l2 === null || l2.title !== 'A' || item.topic.level3 !== null) continue;
    for (const v of topicFields(item.topic, 'fd-reply')) {
      for (const raw of extractLinks(v)) {
        const p = parseAddr(raw);
        if (p !== null && p.filePath === '' && p.parts.join('#') === qAddr) return topicAddr(item.topic);
      }
    }
  }
  return null;
}

/** Все вопросы-подтверждения отвечены `+` (канон: только тогда передаём кодеру). */
export function confirmationsAccepted(content: TFdContent): boolean {
  const qs = confirmationQuestionAddrs(content);
  if (qs.length === 0) return false;
  for (const q of qs) {
    const a = answerAddrFor(content, q);
    if (a === null) return false;
    if (acceptOf(content, a) !== true) return false;
  }
  return true;
}

/** Подтверждения `+`/`+` ещё не потреблены передачей кодеру: ответы-подтверждения
 *  (`ANSWERS n#A m` на вопросы-подтверждения) всё ещё ОТКРЫТЫ. ISSUE-передача кодеру
 *  (detHandoff → buildIssueHandoff) закрывает эти дуги fd-reply; после неё
 *  `confirmationsAccepted` остаётся true (журнал неизменен), поэтому гейт передачи
 *  нельзя вешать на него одного — иначе crash-ответ человека ПОСЛЕ `+`/`+` даст
 *  дубль передачи с пустым fd-reply, а аналитик так и не разберёт ответ. */
export function confirmationsPending(content: TFdContent): boolean {
  if (!confirmationsAccepted(content)) return false;
  const openSet = new Set(openArcs(content).map((a) => a.addr));
  return confirmationQuestionAddrs(content)
    .map((q) => answerAddrFor(content, q))
    .filter((a): a is string => a !== null)
    .every((a) => openSet.has(a));
}

/** Раздел от LLM — это передача кодеру: L1 `# ISSUE` с `fd-to`, покрывающим AI.CODER. */
export function isCoderHandoff(sectionText: string): boolean {
  const parsed = textToStructure(sectionText, true);
  for (const item of parsed.itemList) {
    const l1 = item.topic.level1;
    if (l1 === null || l1.title !== 'ISSUE' || item.topic.level2 !== null) continue;
    if (topicFields(item.topic, 'fd-to').some((r) => roleCovers('AI.CODER', r))) return true;
  }
  return false;
}

/** Перехват свободного хода: модель САМА написала передачу кодеру (ISSUE → AI.CODER).
 *  НЕ срабатывает, когда ISSUE — это уже детерминированная передача от detHandoff
 *  (после `+`/`+`): иначе хост повторно сгенерировал бы ТЗ и вопросы-подтверждения
 *  и зациклился бы на одном и том же подтверждении. */
export function shouldGenerateTaskSpecs(
  detHandoff: string | null,
  section: string | null,
  dryRun: boolean | undefined,
  entry: string,
  specsReady: boolean,
): boolean {
  // Генерация ТЗ — только на ПЕРВУЮ передачу кодеру (`!specsReady`): если файлы уже
  // есть (после цикла «правка → исправил» или повторного `+`/`+`), перегенерация
  // затрёт правку человека. detHandoff (хост уже написал передачу) тоже не перехватываем.
  return detHandoff === null && section === null && !dryRun && !specsReady && isCoderHandoff(entry);
}

/** Текст вопроса-подтверждения (контент — на языке проекта, разметка — не переводится). */
function confirmationText(kind: 'dom' | 'app', language: string | undefined): string {
  if ((language ?? 'ru') !== 'ru') {
    return kind === 'dom'
      ? 'The business specification is ready in [[issue-dom]]. Any objections? If it looks good, reply with just `+`.'
      : 'The technical specification is ready in [[issue-app]]. Any objections? If it looks good, reply with just `+`.';
  }
  return kind === 'dom'
    ? 'Аналитическое ТЗ подготовлено в файле [[issue-dom]]. Есть ли замечания? Если всё устраивает — в ответе просто пришлите `+`.'
    : 'Техническое задание подготовлено в файле [[issue-app]]. Есть ли замечания? Если всё устраивает — в ответе просто пришлите `+`.';
}

/** Детерминированные вопросы-подтверждения (`# QUESTIONS n`, 2 вопроса) от хоста.
 *  `replyAddrs` — ВСЕ открытые дуги, которые эта передача закрывает (как в каноне:
 *  QUESTIONS закрывает все ответы текущей итерации, а не только входную дугу). */
export function buildConfirmationQuestions(
  content: TFdContent,
  replyAddrs: string[],
  now: () => Date,
  language?: string,
): string {
  const qIdx = nextL1Number(content, 'QUESTIONS');
  const stamp = nowStamp(now);
  const replies = replyAddrs.map((a) => `[[#${a}]]`).join(' ');
  return [
    `# QUESTIONS ${qIdx}`,
    `[fd-from:: AI.ANALYST] [fd-createdAt:: ${stamp}] [fd-reply:: ${replies}]`,
    '',
    '## Q 1',
    `[fd-from:: AI.ANALYST] [fd-createdAt:: ${stamp}] [fd-to:: HUMAN.ANALYST]`,
    '',
    confirmationText('dom', language),
    '',
    '## Q 2',
    `[fd-from:: AI.ANALYST] [fd-createdAt:: ${stamp}] [fd-to:: HUMAN.CODER]`,
    '',
    confirmationText('app', language),
    '',
  ].join('\n');
}

/** Детерминированный ISSUE-передача кодеру после `+`/`+`: тело — только ссылки на ТЗ. */
export function buildIssueHandoff(content: TFdContent, now: () => Date, language?: string): string {
  const issueIdx = nextL1Number(content, 'ISSUE');
  const stamp = nowStamp(now);
  const openAddrSet = new Set(openArcs(content).map((a) => a.addr));
  const replies = confirmationQuestionAddrs(content)
    .map((q) => answerAddrFor(content, q))
    .filter((a): a is string => a !== null)
    .filter((a) => openAddrSet.has(a))
    .map((a) => `[[#${a}]]`)
    .join(' ');
  const body = (language ?? 'ru') !== 'ru'
    ? 'Specifications confirmed by the human. The task is in [[issue-dom]] and [[issue-app]]. Proceed.'
    : 'ТЗ подтверждены человеком. Задание — в файлах [[issue-dom]] и [[issue-app]]. Приступай.';
  return [
    `# ISSUE ${issueIdx}`,
    `[fd-from:: AI.ANALYST] [fd-createdAt:: ${stamp}] [fd-to:: AI.CODER] [fd-reply:: ${replies}]`,
    '',
    body,
    '',
  ].join('\n');
}

/** Детерминированные вопросы человеку при НЕ-fatal ошибке сверки плана с БД
 *  (неверная БД/объект/kind в issue-app.md — это правка ТЗ, её делает только человек).
 *  Хост пишет `# QUESTIONS n` от КОДЕРА (`fd-from:: AI.CODER`) с одним `## Q 1` →
 *  HUMAN.CODER, в теле — перечень ошибок и просьба исправить; БЕЗ LLM-аналитика.
 *  `fd-from:: AI.CODER` обязателен: только ответ адресата (`AI.CODER`) закрывает входную
 *  дугу `ISSUE n → AI.CODER` (иначе кодер после правки ТЗ снова получит ту же ISSUE,
 *  а ответ человека навсегда останется открытой дугой к аналитику). */
export function buildCrashQuestions(
  content: TFdContent,
  now: () => Date,
  errors: string[],
  inputArc: string,
  language?: string,
): string {
  const qIdx = nextL1Number(content, 'QUESTIONS');
  const stamp = nowStamp(now);
  const list = errors.map((e) => `- ${e}`).join('\n');
  const body = (language ?? 'ru') !== 'ru'
    ? `The coder returned an error — the spec (issue-app.md) may need a fix. Coder's message:\n\n${list}\n\nCheck and fix it, then reply "remarks resolved".`
    : `Кодер вернул ошибку — возможно, нужно изменить ТЗ (issue-app.md). Сообщение кодера:\n\n${list}\n\nПроверьте и исправьте, затем ответьте «замечания устранены».`;
  return [
    `# QUESTIONS ${qIdx}`,
    `[fd-from:: AI.CODER] [fd-createdAt:: ${stamp}] [fd-reply:: [[#${inputArc}]]]`,
    '',
    '## Q 1',
    `[fd-from:: AI.CODER] [fd-createdAt:: ${stamp}] [fd-to:: HUMAN.CODER]`,
    '',
    body,
    '',
  ].join('\n');
}

/** Генерация двух ТЗ-артефактов аналитиком (2 вызова LLM, без БД), запись в taskDir.
 *  issue-app.md строго валидируется движком (taskCheck: `## OBJECT n` + obj-*), поэтому
 *  промпт фиксирует формат с примером; расхождение → fail-closed CRASH на валидации. */
async function generateTaskSpecs(
  roleCfg: TFdRoleRegistry,
  providerCfg: TFdProviderRegistry,
  modelCfg: TFdModelRegistry,
  taskDir: string,
  journal: string,
  language: string | undefined,
  warnings: string[],
): Promise<void> {
  const role = 'AI.ANALYST';
  const model = resolveRole(roleCfg, role)?.model;
  if (model === undefined) throw new Error('AI.ANALYST: no model set in fd.role.yaml');
  const provider = resolveModel(providerCfg, modelCfg, model);
  if (provider === null) throw new Error(`AI.ANALYST: model ${model} is not bound to any provider`);
  const onUsage = makeRecorder(taskDir, role, model, (m) => warnings.push(`price.csv: ${m}`));
  const lang = language ?? 'ru';

  const domSystem = [
    'You are AI.ANALYST in the flowdini methodology.',
    'Write the business specification (issue-dom.md): what the human wants, in business terms — goals, scope, acceptance criteria, constraints, "what NOT to do".',
    'This document is read by a business analyst. Describe ONLY the business need, NOT the technical implementation.',
    'FORBIDDEN in issue-dom.md (all of it belongs in issue-app.md for the coder):',
    '- physical database object names, table names, column names, field names, schema names;',
    '- data types, engines, SQL terms (view, procedure, function, trigger, index, materialized, PRIMARY KEY, JOIN, GROUP BY, etc.);',
    '- the chosen implementation form (e.g. "a view in MSSQL") or any "do not create a procedure/function instead" constraints.',
    'Refer to entities and fields by their BUSINESS meaning only ("warehouse", "product", "quantity on hand", "warehouse code", "product name"), never by their database identifiers.',
    `Language: ${lang}. Plain prose and bullet lists ONLY. NO markdown headings (#), NO fd-* properties, NO [[links]].`,
  ].join('\n');
  const domText = (
    await runRole({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.vendorModel, system: domSystem, user: journal, onUsage })
  ).trim();
  await writeFile(join(taskDir, DOM_FILE), domText + '\n');

  const appSystem = [
    'You are AI.ANALYST in the flowdini methodology.',
    'Write the technical specification (issue-app.md) for AI.CODER, based on the business spec (issue-dom.md).',
    'EXACT format (machine-validated — deviating breaks the run):',
    '',
    '# ISSUE 1',
    '',
    '## OBJECT 1',
    '[fd-from:: AI.ANALYST] [fd-createdAt:: <ISO-8601 UTC, no milliseconds>] [fd-to:: AI.CODER] [obj-kind:: <procedure|function|view>] [obj-action:: <create|edit>] [obj-path:: <db.schema.name>]',
    '',
    '<what this object must do, in prose>',
    '',
    '## OBJECT 2',
    '... (one "## OBJECT N" per database object, N = 1, 2, 3 ...)',
    '',
    'Rules:',
    '- obj-kind is one of: procedure, function, view.',
    '- obj-action is exactly "create" (object does not exist yet) or "edit" (object exists).',
    '- obj-path is db.schema.name (no empty segments, no spaces).',
    '- Each OBJECT declares exactly one obj-kind, one obj-action, one or more obj-path.',
    '- Headings ALWAYS numbered: "# ISSUE 1", "## OBJECT N".',
    '- NO [[links]], no sections beyond OBJECTs.',
    `Language of prose: ${lang}.`,
  ].join('\n');
  const appUser = `${journal}\n\n--- Business specification (issue-dom.md) ---\n${domText}`;
  const appText = (
    await runRole({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.vendorModel, system: appSystem, user: appUser, onUsage })
  ).trim();
  await writeFile(join(taskDir, APP_FILE), appText + '\n');
}

export async function run(opts: TFdRunOptions): Promise<TFdRunResult> {
  const chatPath = join(opts.taskDir, CHAT_FILE);
  const knowledgeRoot = opts.knowledgeRoot ?? opts.taskDir;
  const knowledge = new KnowledgeService(knowledgeRoot);
  const connection = opts.connection ?? 'mssql';
  const maxSteps = opts.maxSteps ?? 1;
  // `run()` — публичный API: лимит шагов обязан быть целым >= 1, иначе цикл ведёт
  // себя недетерминированно (дробный maxSteps даёт лишний проход).
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error(`maxSteps must be an integer >= 1, got ${JSON.stringify(maxSteps)}`);
  }
  const fixMode = opts.spec.fixMode ?? 'item';
  const wantSkeleton = opts.spec.answersSkeleton === true;
  const result: TFdRunResult = { steps: 0, stoppedFor: null, errors: [], warnings: [], hitMaxSteps: false, drySections: [], dryWarnings: [] };

  let journal: string;
  if (!existsSync(chatPath)) {
    // Первичный вход: журнала ещё нет — AI.WRITER собирает его из сырья
    // (issue-draft.md + docx/xlsx/pdf/картинки). dry-run журнал не пишет.
    if (opts.dryRun === true) {
      result.errors.push('chat.md not found — AI.WRITER would create it (dry-run does not write the journal)');
      return result;
    }
    journal = await runWriter(opts.role, opts.provider, opts.model, opts.taskDir, result.warnings);
    await writeFile(chatPath, journal);
    result.steps += 1;
  } else {
    journal = await readFile(chatPath, 'utf8');
  }
  let content = textToStructure(journal, true);

  // C4: пред-проверка исходного состояния — не начинаем писать поверх уже битого
  // журнала (объектная часть issue-app.md и структура chat.md проверяются до агента).
  let initialErrs: Array<{ relativeFileName: string; error: string }>;
  try {
    initialErrs = await taskCheck(opts.taskDir, { exclude: ['issue-draft.md', 'issue-dom.md', 'knowledge-candidates.md'], knowledgeRoot });
  } catch (e) {
    initialErrs = [{ relativeFileName: CHAT_FILE, error: `taskCheck failed: ${String((e as Error)?.message ?? e)}` }];
  }
  if (initialErrs.length > 0) {
    result.errors.push(...initialErrs.map((e) => `${e.relativeFileName}: ${e.error}`));
    return result;
  }
  // R4: незакрытый fence в конце журнала — битое состояние: следующий раздел (включая
  // `# CRASH`) попал бы внутрь fence и не распарсился. Стоп до агента.
  if (hasOpenFence(journal)) {
    result.errors.push('journal ends with an unclosed fence — close it and restart');
    return result;
  }

  // Лимит шагов = общий бюджет прогона: шаг AI.WRITER (создание chat.md) тратит его
  // наравне с ролями цикла, поэтому при maxSteps=1 первый запуск делает ТОЛЬКО разбор
  // драфта, а каждый следующий запуск — ровно один шаг цикла.
  for (let i = result.steps; i < maxSteps; i++) {
    const step = nextStep(content);
    if (step === null) {
      // Движок останавливает на CRASH так же, как на DONE; здесь различаем причину.
      if (isCrashed(content)) {
        result.errors.push('journal contains # CRASH — investigate, fix, delete the section and restart');
      }
      break;
    }
    const addressedRole = step.arc.to[0];
    if (roleCovers('HUMAN', addressedRole)) {
      result.stoppedFor = addressedRole;
      break;
    }
    // Канон: код пишет JUNIOR, правки — SENIOR (INSTANCE наследует FUNC, если не задан в SPEC).
    const role = step.section === 'CODE' ? 'AI.CODER.JUNIOR'
      : step.section === 'FIX' ? 'AI.CODER.SENIOR'
      : addressedRole;
    // Исполнитель обязан покрывать адресата дуги — иначе ответ не закроет дугу и цикл
    // упрётся в maxSteps. Секции CODE/FIX назначают JUNIOR/SENIOR: если ISSUE адресован
    // конкретному INSTANCE (напр. AI.CODER.SENIOR), которого исполнитель не покрывает, —
    // детерминированный стоп с подсказкой, а не тихий цикл.
    if (!roleCovers(addressedRole, role)) {
      result.errors.push(
        `role ${role} does not cover arc addressee ${addressedRole}: address ISSUE to a role the executor covers (${step.section ?? 'free section'})`,
      );
      break;
    }
    // Единые часы на весь шаг: фикс-справка и штампы используют один `now` (детерминизм).
    const stepNow = new Date();
    const now = () => stepNow;
    const brief = roleBrief(opts.spec, role, content);
    const roleEntry = resolveRole(opts.role, role);
    if (roleEntry === undefined) {
      result.errors.push(`role ${role}: no model set in fd.role.yaml`);
      break;
    }
    const model = roleEntry.model;
    const allowNames = roleDbAllow(roleEntry);
    const provider = resolveModel(opts.provider, opts.model, model);
    if (provider === null) {
      result.errors.push(`role ${role}: model ${model} is not bound to any provider`);
      break;
    }
    // Канон: когда оба вопроса-подтверждения отвечены `+` и эти ответы ещё ОТКРЫТЫ
    // (не съедены предыдущей передачей), хост сам пишет передачу кодеру (ISSUE со
    // ссылками на ТЗ) — без вызова модели. Срабатывает только на свободном ходе
    // аналитика (ANSWERS → AI.ANALYST) при сгенерированных ТЗ-файлах. Проверка по
    // открытости (confirmationsPending, а не confirmationsAccepted) не даёт повторной
    // передачи на crash-ответе после `+`/`+`.
    const detHandoff =
      step.section === null &&
      !opts.dryRun &&
      roleCovers('AI.ANALYST', role) &&
      specsExist(opts.taskDir) &&
      confirmationsPending(content)
        ? buildIssueHandoff(content, now, opts.spec.language)
        : null;
    const gate = step.section === 'REVIEW' && gateDue(content, opts.spec);
    let system: string;
    try {
      system = await buildSystemPrompt(role, model, allowNames, brief.budget, brief.context, brief.knowledge, knowledge, gate, opts.db !== undefined ? connection : null, opts.spec.language);
    } catch (e) {
      result.errors.push(String((e as Error)?.message ?? e));
      break;
    }
    const l1Number = nextL1Number(content, step.section ?? 'ISSUE');
    const reference =
      step.section === 'FIX' && fixMode === 'item' && opts.spec.fixReference === true
        ? fixReference(content, step.arc.addr, now)
        : undefined;
    // Accept-политика: детерминированный accept-статус дуги-ответа человека
    // (`ANSWERS n#A m`). Применяется только на маршруте аналитика (ANSWERS адресован
    // AI.ANALYST): иначе accept-разбор не валиден. `null` (не ответ человека) → undefined.
    const acceptAnswer =
      step.section === null && roleCovers('AI.ANALYST', role)
        ? acceptOf(content, step.arc.addr)
        : null;
    // R9: заголовок REVIEW закрывает только открытые дуги CODE/FIX, адресованные
    // ТЕКУЩЕМУ исполнителю (roleCovers), а не всё семейство AI.REVIEWER — иначе сюда
    // попали бы не-CODE/FIX дуги и дуги к другому экземпляру ревьюера, которые этот
    // автор не закроет. R7: REVIEW дополнительно получает актуальный post-change снимок.
    const reviewAddrs =
      step.section === 'REVIEW'
        ? openArcs(content)
            .filter(
              (a) =>
                (a.addr.startsWith('CODE ') || a.addr.startsWith('FIX ')) &&
                a.to.some((r) => roleCovers(role, r)),
            )
            .map((a) => a.addr)
        : [step.arc.addr];
    const snapshotText = step.section === 'REVIEW' ? await readLatestSnapshot(opts.taskDir) : undefined;
    const user = buildUserPrompt(role, journal, step.section, step.arc.addr, l1Number, {
      fixMode,
      fixReference: reference,
      acceptAnswer: acceptAnswer ?? undefined,
      snapshotText: snapshotText ?? undefined,
      reviewAddrs: step.section === 'REVIEW' ? reviewAddrs : undefined,
    });
    let dbTools: TFdDbTool[] = [];
    try {
      dbTools = roleTools(allowNames, role, opts.db) ?? [];
    } catch (e) {
      result.errors.push(String((e as Error)?.message ?? e));
      break;
    }
    // Инструменты агента = БД-инструменты роли (fd.role.yaml db.allow-tool) + grep по
    // knowledge (доступен ВСЕМ ролям: селекция ограничивает врезку, а не доступ).
    const tools: TFdTool[] = [...dbTools, ...knowledge.tools];
    const dbAllowed = new Set(dbTools.map((t) => t.name));
    // budget.maxTurns (SPEC) — лимит tool-calling ходов на шаг роли; иначе 8 (по умолчанию).
    const budgetTurns = brief.budget?.maxTurns;
    const maxTurns = typeof budgetTurns === 'number' && Number.isInteger(budgetTurns) && budgetTurns >= 1 ? budgetTurns : undefined;
    const callTool = async (n: string, a: Record<string, unknown>) => {
      // searchKnowledge — чтение без side-effect, разрешено всем ролям и в dry-run.
      if (n === 'searchKnowledge') {
        return knowledge.call(n, a);
      }
      if (opts.db === undefined) {
        throw new Error(`tool ${n}: no DB client is set`);
      }
      // Защита: агент может вызвать только инструменты своей роли (fd.role.yaml db.allow-tool).
      const verdict = toolCallVerdict(n, dbAllowed, opts.dryRun === true);
      if (verdict === 'forbid') {
        if (opts.dryRun) {
          // dry-run: не бросаем (иначе catch запишет CRASH в журнал), а фиксируем
          // недозволенный вызов для вывода и даём агенту дописать раздел.
          result.dryWarnings.push(`${n} (role ${role})`);
          return JSON.stringify({ ok: false, forbidden: true, note: `tool ${n} is not allowed for role ${role}` });
        }
        // Недозволенный вызов в обычном прогоне: оставляем след + сообщаем агенту.
        result.warnings.push(`${n} (role ${role})`);
        throw new Error(`tool ${n} is not allowed for role ${role}`);
      }
      if (verdict === 'skip') {
        return JSON.stringify({ ok: true, skipped: true, note: 'dry-run: DB unchanged' });
      }
      return opts.db.call(n, a);
    };

    // Пре-проверка плана кодера (OBJECT в issue-app.md): create ⇒ объекта ещё нет,
    // edit ⇒ есть, тип в БД совпадает. Только при ПЕРВОМ входе кодера (в журнале ещё
    // нет CODE): после CODE объекты уже созданы, повторная сверка даст ложное «already exists».
    if (step.section === 'CODE' && opts.db !== undefined) {
      if (!level1List(content).some((l) => l.title === 'CODE')) {
        const plan = await collectTaskObjects(opts.taskDir);
        // Сначала сверка плана с БД: провал — стоп, ничего не пишем (в т.ч. baseline),
        // чтобы после исправления плана baseline переснялся по-новому.
        const valErrs = await validateDbObject(plan, makeLookup(opts.db, connection));
        if (valErrs.length > 0) {
          const msgs = valErrs.map((e) => `${e.objPath}: ${e.error}`);
          result.errors.push(...msgs);
          const fatal = valErrs.some((e) => e.fatal === true);
          if (fatal) {
            // Инфраструктурный сбой (БД недоступна/сбой адаптера) — терминальный CRASH:
            // человек/аналитик это данными задачи не починят.
            await writeCrash(chatPath, journal, msgs);
          } else {
            // Ошибка плана (ТЗ), не инфраструктура: хост детерминированно спрашивает
            // человека (правку issue-app.md делает только человек), БЕЗ LLM-аналитика.
            let questions = buildCrashQuestions(content, now, msgs, step.arc.addr, opts.spec.language);
            if (wantSkeleton) {
              const skel = answersSkeleton(questions, content, now);
              if (skel !== null) questions = `${questions.trim()}\n\n${skel}`;
            }
            await writeHostSection(chatPath, journal, questions);
          }
          break;
        }
        // Baseline «до всех изменений»: один раз, при первом входе кодера (план уже
        // зафиксирован в issue-app.md и прошёл сверку). Для create-объектов список
        // пуст (= «до» ничего не было). В dry-run не пишем.
        if (!opts.dryRun) {
          const baselineManifest = await readIfExists(join(opts.taskDir, 'snapshots', 'baseline', 'manifest.json'));
          if (baselineManifest === null) {
            // C5: ошибки baseline собираем отдельно — манифест пишем только при полном
            // снимке, иначе следующий запуск сочтёт неполный baseline готовым и не доснимет.
            const baselineErrors: string[] = [];
            const existing: TFdDbObject[] = [];
            for (const o of plan) {
              const l = await makeLookup(opts.db, connection)(o.objPath);
              if (l.exists === true) existing.push(o);
              else if (l.exists === null) baselineErrors.push(`baseline: cannot verify ${o.objPath}`);
            }
            const defs = await snapshotDefinitions(existing, makeGetDefinition(opts.db, connection), baselineErrors);
            if (baselineErrors.length > 0) {
              result.errors.push(...baselineErrors);
              await writeCrash(chatPath, journal, baselineErrors);
              break;
            }
            await captureSnapshot(opts.taskDir, 'baseline', defs);
          } else {
            // R17: baseline уже снят — проверить его актуальность относительно плана.
            // План мог измениться после снятия (объект удалён/добавлен/стал edit), а guard
            // «до первого CODE» не переснимет: расхождение стопит, человек удаляет
            // snapshots/baseline/ и перезапускает.
            let manifest: { objects?: Array<{ objPath?: string }> };
            try {
              manifest = JSON.parse(baselineManifest) as { objects?: Array<{ objPath?: string }> };
            } catch {
              const msg = 'baseline manifest.json is unreadable — delete snapshots/baseline/ and restart';
              result.errors.push(msg);
              await writeCrash(chatPath, journal, [msg]);
              break;
            }
            const manifestPaths = new Set((manifest.objects ?? []).map((o) => o.objPath).filter((p) => p !== undefined && p.trim() !== '') as string[]);
            const planPaths = new Set(plan.map((o) => o.objPath));
            const stale = [...manifestPaths].filter((p) => !planPaths.has(p));
            const missing = plan.filter((o) => o.objAction === 'edit' && !manifestPaths.has(o.objPath)).map((o) => o.objPath);
            if (stale.length > 0 || missing.length > 0) {
              result.errors.push(
                `baseline устарел относительно плана (в baseline, но не в плане: ${stale.join(', ') || '—'}; edit без baseline: ${missing.join(', ') || '—'}) — удалите snapshots/baseline/ и перезапустите`,
              );
              break;
            }
          }
        }
      }
    }

    let sectionText: string;
    if (detHandoff !== null) {
      sectionText = detHandoff;
    } else try {
      sectionText = await runRole({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.vendorModel,
        system,
        user,
        tools,
        callTool,
        maxTurns,
        onUsage: opts.dryRun
          ? undefined
          : makeRecorder(opts.taskDir, role, model, (m) => result.warnings.push(`price.csv: ${m}`)),
      });
    } catch (err) {
      const msg = `${role}: ${err instanceof Error ? err.message : String(err)}`;
      if (opts.dryRun) {
        // dry-run не пишет журнал (# CRASH не уместен), но сбой роли — ошибка:
        // прогон не завершился штатно, exit-код должен быть ненулевым.
        result.errors.push(msg);
        break;
      }
      await writeCrash(chatPath, journal, [msg]);
      result.errors.push(msg);
      break;
    }

    // Хост проставляет L1-заголовок (и свойства для CODE), затем перезаписывает
    // детерминированные fd-from/fd-createdAt на топиках LLM (подзаголовки REVIEW/FIX
    // и L1+подзаголовки в null-кейсе). CODE — только тело без заголовков: пост-обработку
    // пропускаем, чтобы не трогать тело (в т.ч. fenced SQL).
    // C3: для non-null секций срезаем L1-заголовки из ответа модели (вне fence) — хост
    // ставит L1 сам, `# ISSUE 7` в теле модели не должен стать топиком. Null-кейс модель
    // пишет L1 сама — не трогаем.
    const sanitized = step.section !== null ? stripL1Headers(sectionText) : numberL1Headers(sectionText, content);
    // reviewAddrs вычислен выше (до промпта, R9): REVIEW закрывает все совместимые
    // открытые дуги CODE/FIX к текущему ревьюеру одним разделом (список fd-reply).
    let entry: string;
    let qErrors: string[] = [];
    if (step.section === 'FIX' && fixMode === 'item') {
      entry = stampFixItem(sanitized.trim(), role, l1Number, step.arc.addr, now);
    } else if (step.section === 'CODE') {
      entry = `${stampHeader('CODE', role, l1Number, [step.arc.addr], now)}${sanitized.trim()}`;
    } else {
      const stamped = stampRoleFields(sanitized, role, now).trim();
      const q = stampQuestions(stamped, role, now, step.section === null ? step.arc.addr : undefined);
      qErrors = q.errors;
      entry = `${stampHeader(step.section, role, l1Number, reviewAddrs, now)}${q.text.trim()}`;
    }

    // Канон: свободный ход модели, адресованный кодеру (ISSUE → AI.CODER), хост
    // превращает в генерацию двух ТЗ-файлов + вопросы-подтверждения человеку.
    // Передача кодеру допустима только после `+`/`+` — ISSUE со ссылками пишет сам
    // хост (detHandoff выше), поэтому сюда модель при подтверждении не доходит.
    if (shouldGenerateTaskSpecs(detHandoff, step.section, opts.dryRun, entry, specsExist(opts.taskDir))) {
      try {
        await generateTaskSpecs(opts.role, opts.provider, opts.model, opts.taskDir, journal, opts.spec.language, result.warnings);
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        await writeCrash(chatPath, journal, [msg]);
        result.errors.push(msg);
        break;
      }
      // Все открытые дуги, адресованные аналитику — их передача кодеру закрывает разом
      // (как в каноне: QUESTIONS закрывает все ответы текущей итерации).
      const analystArcs = openArcs(content)
        .filter((a) => a.to.some((r) => roleCovers('AI.ANALYST', r)))
        .map((a) => a.addr);
      entry = buildConfirmationQuestions(content, analystArcs.length > 0 ? analystArcs : [step.arc.addr], now, opts.spec.language);
    }

    // answers-skeleton: к QUESTIONS хост дописывает заготовку ANSWERS (пустые
    // `## A n` с fd-state:: draft) — человеку останется тело + снятие draft.
    if (wantSkeleton) {
      const skel = answersSkeleton(entry, content, now);
      if (skel !== null) entry = `${entry.trim()}\n\n${skel}`;
    }

    // dry-run: раздел не пишем в журнал — отдаём текстом наружу и выходим.
    if (opts.dryRun) {
      if (qErrors.length > 0) result.dryWarnings.push(...qErrors);
      result.drySections.push(entry.trim());
      break;
    }

    const candidate = `${journal.trimEnd()}\n\n${entry.trim()}\n`;
    const tmpPath = `${chatPath}.tmp`;
    // K4: валидация кандидата ДО публикации — taskCheck по содержимому chat.md-кандидата
    // (override), журнал на диске ещё не тронут. Битый раздел в журнал не попадает.
    content = textToStructure(candidate, true);
    let errs: Array<{ relativeFileName: string; error: string }> = [];
    // QUESTIONS-адресация: невалидный/отсутствующий маркер fd-domain или неканоничный
    // подзаголовок — fail-closed (вопрос без адресата не публикуем).
    if (qErrors.length > 0) {
      errs.push(...qErrors.map((e) => ({ relativeFileName: CHAT_FILE, error: e })));
    }
    // R4: свободный ход обязан дать РОВНО один новый L1 допустимого типа (ISSUE/QUESTIONS)
    // и закрыть входную дугу — иначе ход засчитан без нового раздела/прогресса и та же
    // дуга вернётся следующим шагом. `steps++` считает состоявшийся переход, не структуру.
    if (step.section === null) {
      const before = level1List(textToStructure(journal, true));
      const after = level1List(content);
      let added = after.filter((l) => !before.some((b) => b.title === l.title && b.idx === l.idx));
      // answers-skeleton: ход QUESTIONS дополнительно даёт хост-заготовку `# ANSWERS`
      // (все подтопики draft) — это не раздел-прогресс, в счёт не идёт.
      if (wantSkeleton) {
        added = added.filter((l) => !(l.title === 'ANSWERS' && answersAreDraft(content, l)));
      }
      if (added.length !== 1) {
        errs.push({ relativeFileName: CHAT_FILE, error: `free move: expected exactly one new L1 section, got ${added.length}` });
      } else if (added[0].title !== 'ISSUE' && added[0].title !== 'QUESTIONS') {
        errs.push({ relativeFileName: CHAT_FILE, error: `free move: invalid section type "${added[0].title}" (allowed: ISSUE, QUESTIONS)` });
      }
      if (openArcs(content).some((a) => a.addr === step.arc.addr)) {
        errs.push({ relativeFileName: CHAT_FILE, error: `free move: section did not close the input arc ${step.arc.addr}` });
      }
    }
    // C3: тело CODE и item-FIX не должно содержать заголовков — их проставляет хост,
    // L2/L3 из прозы модели стали бы подтопиками и подделали маршрут дуг.
    if ((step.section === 'CODE' || (step.section === 'FIX' && fixMode === 'item')) && hasHeadings(sanitized)) {
      errs.push({ relativeFileName: CHAT_FILE, error: `${step.section} body must not contain headings (the host stamps them)` });
    } else {
      try {
        errs = await taskCheck(opts.taskDir, {
          exclude: ['issue-draft.md', 'issue-dom.md', 'knowledge-candidates.md'],
          knowledgeRoot,
          override: { fileName: CHAT_FILE, text: candidate },
        });
      } catch (e) {
        errs = [{ relativeFileName: CHAT_FILE, error: `taskCheck failed: ${String((e as Error)?.message ?? e)}` }];
      }
    }
    // P0: при превышении reviewLimit гейт обязателен — этот REVIEW обязан начинаться
    // с `## Q` к HUMAN.CODER (taskCheck проверяет порядок/адресат, но не наличие).
    if (gate && step.section === 'REVIEW') {
      const hasGateQ = content.itemList.some(
        (it) => it.topic.level1?.title === 'REVIEW' && it.topic.level1.idx === l1Number && it.topic.level2?.title === 'Q',
      );
      if (!hasGateQ) {
        errs.push({ relativeFileName: CHAT_FILE, error: `gate due: REVIEW ${l1Number} must start with ## Q to HUMAN.CODER` });
      }
    }
    if (errs.length > 0) {
      // Битый раздел не публикуем: откат к состоянию ДО ответа роли + # CRASH.
      const crashBody = buildCrash(errs.map((e) => `${e.relativeFileName}: ${e.error}`), sectionText);
      const rolledBack = `${journal.trimEnd()}\n\n${crashBody}\n`;
      await writeFile(tmpPath, rolledBack);
      await rename(tmpPath, chatPath);
      // Не затираем ранее накопленные ошибки (baseline/snapshot) и отражаем фактическое
      // состояние диска — иначе нижний knowledge-candidates увидит DONE из отвергнутого кандидата.
      result.errors.push(...errs.map((e) => `${e.relativeFileName}: ${e.error}`));
      content = textToStructure(rolledBack, true);
      break;
    }
    // Атомарная запись: tmp + rename — журнал никогда не остаётся полузаписанным.
    await writeFile(tmpPath, candidate);
    await rename(tmpPath, chatPath);
    result.steps++;
    journal = candidate;

    // Снапшот после CODE/FIX: определения объектов → captureSnapshot.
    // F5: при неполном наборе определений манифест НЕ пишем и прогон стопим — иначе
    // частичный снимок следующий запуск сочтёт готовым и не доснимет.
    if (step.section === 'CODE' || step.section === 'FIX') {
      if (opts.db !== undefined) {
        const snapErrors: string[] = [];
        const defs = await snapshotDefinitions(await collectTaskObjects(opts.taskDir), makeGetDefinition(opts.db, connection), snapErrors);
        if (snapErrors.length > 0) {
          result.errors.push(...snapErrors);
          break;
        }
        const iteration = level1List(content).filter((l) => l.title === 'CODE' || l.title === 'FIX').length;
        await captureSnapshot(opts.taskDir, iteration, defs);
      }
    }
  }
  if (result.errors.length === 0 && result.stoppedFor === null && result.steps >= maxSteps && nextStep(content) !== null) {
    result.hitMaxSteps = true;
  }
  // Завершённый таск (последний L1 — DONE) → кандидаты в knowledge. Генерация только один
  // раз (если файла ещё нет); ошибка генерации не роняет прогон.
  const l1s = level1List(content);
  if (!opts.dryRun && l1s.length > 0 && l1s[l1s.length - 1].title === 'DONE') {
    if ((await readIfExists(join(opts.taskDir, 'knowledge-candidates.md'))) === null) {
      try {
        await generateKnowledgeCandidates(opts.role, opts.provider, opts.model, opts.taskDir, journal, result.warnings);
      } catch {
        // пропускаем: knowledge-candidates — не критично для результата таска
      }
    }
  }
  return result;
}
