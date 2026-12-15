import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  makeLookup,
  makeGetDefinition,
  collectTaskObjects,
  buildUserPrompt,
  nowStamp,
  stampHeader,
  stampRoleFields,
  stampQuestions,
  stampFixItem,
  answersSkeleton,
  buildCrash,
  isNotFoundError,
  snapshotDefinitions,
  toolCallVerdict,
  stripL1Headers,
  hasHeadings,
  numberL1Headers,
  hasOpenFence,
  readLatestSnapshot,
  confirmationQuestionAddrs,
  answerAddrFor,
  confirmationsAccepted,
  confirmationsPending,
  isCoderHandoff,
  shouldGenerateTaskSpecs,
  buildConfirmationQuestions,
  buildIssueHandoff,
  buildCrashQuestions,
} from '../src/driver.js';
import type { TFdDbClient } from '../src/db.js';
import { textToStructure } from 'flowdini-spec';

// Мок прямого БД-клиента: эмулирует только db.meta.getDdl (единственное, что
// используют makeLookup/makeGetDefinition). Остальные поля — заглушки.
function mockDb(
  getDdl: (args: { name: string; objectType: string; schema?: string }) =>
    | { ok: true; result: Array<{ definition: string | null }> }
    | { ok: false; error: unknown },
): TFdDbClient {
  return {
    tools: [],
    call: async () => JSON.stringify({ ok: false, error: { message: 'unused' } }),
    meta: { getDdl } as unknown as TFdDbClient['meta'],
    close: async () => {},
  };
}

const foundDef = (def: string) => ({ ok: true as const, result: [{ definition: def }] });
const notFound = { ok: true as const, result: [] as Array<{ definition: string | null }> };

describe('isNotFoundError', () => {
  it('русский «не найден» — true', () => {
    expect(isNotFoundError(new Error('procedure "x" не найден'))).toBe(true);
  });
  it('not_found — true', () => {
    expect(isNotFoundError(new Error('not_found'))).toBe(true);
  });
  it('сбой соединения — false', () => {
    expect(isNotFoundError(new Error('connection refused'))).toBe(false);
  });
  it('database does not exist — false (сбой БД, не «объекта нет»)', () => {
    expect(isNotFoundError(new Error('database "x" does not exist'))).toBe(false);
  });
  it('connection not found — false (сбой подключения, не «объекта нет»)', () => {
    expect(isNotFoundError(new Error('connection "x" not found'))).toBe(false);
  });
});

describe('makeLookup', () => {
  it('найденная процедура → exists:true, kind:procedure', async () => {
    const db = mockDb((args) => {
      if (args.objectType === 'procedure') return foundDef('CREATE PROCEDURE dbo.sp_x AS BEGIN SELECT 1 END');
      return notFound;
    });
    const lookup = makeLookup(db, 'mssql');
    await expect(lookup('dbo.sp_x')).resolves.toEqual({ exists: true, kind: 'procedure' });
  });

  it('объект отсутствует (все типы not_found) → exists:false', async () => {
    const db = mockDb(() => notFound);
    const lookup = makeLookup(db, 'mssql');
    await expect(lookup('dbo.missing')).resolves.toEqual({ exists: false, kind: null });
  });

  it('сбой соединения → exists:null (не «not found»)', async () => {
    const db = mockDb(() => {
      throw new Error('connection refused');
    });
    const lookup = makeLookup(db, 'mssql');
    await expect(lookup('dbo.sp_x')).resolves.toEqual({ exists: null, kind: null });
  });
  it('ok:false в getDdl — сбой, exists:null (не «объекта нет»)', async () => {
    const db = mockDb(() => ({ ok: false, error: { message: 'connection lost' } }));
    const lookup = makeLookup(db, 'mssql');
    await expect(lookup('dbo.sp_x')).resolves.toEqual({ exists: null, kind: null });
  });
  it('трёхчастный obj-path с БД, не совпадающей с connection → exists:null с причиной (префикс не игнорируем)', async () => {
    const db = mockDb(() => {
      throw new Error('не должен вызываться');
    });
    const lookup = makeLookup(db, 'mssql');
    await expect(lookup('otherdb.dbo.sp_x')).resolves.toEqual({
      exists: null,
      kind: null,
      reason: 'obj-path otherdb.dbo.sp_x: database "otherdb" does not match connection "mssql"',
    });
  });
});

describe('makeGetDefinition', () => {
  it('возвращает определение', async () => {
    const db = mockDb((args) => {
      if (args.objectType === 'procedure') return foundDef('CREATE PROCEDURE dbo.sp_x AS BEGIN SELECT 1 END');
      return notFound;
    });
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('dbo.sp_x')).resolves.toBe('CREATE PROCEDURE dbo.sp_x AS BEGIN SELECT 1 END');
  });

  it('not_found по всем типам → бросает «not_found»', async () => {
    const db = mockDb(() => notFound);
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('dbo.x')).rejects.toThrow('not_found');
  });

  it('сбой соединения пробрасывается наружу', async () => {
    const db = mockDb(() => {
      throw new Error('connection refused');
    });
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('dbo.x')).rejects.toThrow('connection refused');
  });
  it('ok:false в getDdl — сбой, не «объекта нет»', async () => {
    const db = mockDb(() => ({ ok: false, error: { message: 'x' } }));
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('dbo.x')).rejects.toThrow('ok:false');
  });
  it('пустое определение — сбой, не «пустой» текст', async () => {
    const db = mockDb(() => ({ ok: true, result: [{ definition: '   ' }] }));
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('dbo.x')).rejects.toThrow('empty definition');
  });
  it('трёхчастный obj-path с БД, не совпадающей с connection → бросает', async () => {
    const db = mockDb(() => {
      throw new Error('не должен вызываться');
    });
    const get = makeGetDefinition(db, 'mssql');
    await expect(get('otherdb.dbo.sp_x')).rejects.toThrow('does not match connection');
  });
});

describe('collectTaskObjects', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fd-driver-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('читает только issue-app.md, игнорирует result-app.md и chat.md', async () => {
    const obj = (path: string) =>
      `# ISSUE 1\n\n## OBJECT 1\n[obj-kind:: procedure] [obj-action:: create] [obj-path:: ${path}]\n\nbody\n`;
    await writeFile(join(dir, 'issue-app.md'), obj('dbo.p_a'));
    await writeFile(join(dir, 'result-app.md'), obj('dbo.v_b'));
    await writeFile(join(dir, 'chat.md'), obj('dbo.ignore'));
    const objs = await collectTaskObjects(dir);
    expect(objs.map((o) => o.objPath)).toEqual(['dbo.p_a']);
  });

  it('рекурсивно находит в подпапке', async () => {
    const sub = join(dir, 'knowledge');
    await mkdir(sub, { recursive: true });
    await writeFile(
      join(sub, 'issue-app.md'),
      '# ISSUE 1\n\n## OBJECT 1\n[obj-kind:: function] [obj-action:: create] [obj-path:: dbo.deep]\n\nbody\n',
    );
    const objs = await collectTaskObjects(dir);
    expect(objs.some((o) => o.objPath === 'dbo.deep')).toBe(true);
  });

  it('дедуп по obj-path внутри issue-app.md', async () => {
    const a = '# ISSUE 1\n\n## OBJECT 1\n[obj-kind:: procedure] [obj-action:: create] [obj-path:: dbo.dup]\n\nbody\n\n## OBJECT 2\n[obj-kind:: procedure] [obj-action:: edit] [obj-path:: dbo.dup]\n\nbody\n';
    await writeFile(join(dir, 'issue-app.md'), a);
    const objs = await collectTaskObjects(dir);
    expect(objs.filter((o) => o.objPath === 'dbo.dup').length).toBe(1);
  });

  it('не заходит в snapshots/ и скрытые каталоги', async () => {
    const snap = join(dir, 'snapshots');
    await mkdir(snap, { recursive: true });
    await writeFile(join(snap, 'issue-app.md'), '# ISSUE 1\n\n## OBJECT 1\n[obj-kind:: procedure] [obj-action:: create] [obj-path:: dbo.snap]\n\nbody\n');
    const objs = await collectTaskObjects(dir);
    expect(objs.some((o) => o.objPath === 'dbo.snap')).toBe(false);
  });
});

describe('snapshotDefinitions', () => {
  const obj = (objPath: string) => ({ objPath, objKind: 'procedure' as const, objAction: 'edit' as const });

  it('найденные → в снапшот, ошибок нет', async () => {
    const errors: string[] = [];
    const defs = await snapshotDefinitions([obj('dbo.a'), obj('dbo.b')], async (p) => `DEF ${p}`, errors);
    expect(defs).toEqual([
      { objPath: 'dbo.a', definition: 'DEF dbo.a' },
      { objPath: 'dbo.b', definition: 'DEF dbo.b' },
    ]);
    expect(errors).toEqual([]);
  });

  it('not_found → «объекта нет в БД», объект пропущен', async () => {
    const errors: string[] = [];
    const defs = await snapshotDefinitions(
      [obj('dbo.a')],
      async () => {
        throw new Error('объект "dbo.a" не найден');
      },
      errors,
    );
    expect(defs).toEqual([]);
    expect(errors).toEqual(['snapshot: dbo.a: object not in DB']);
  });

  it('сбой БД → ошибка с текстом, объект пропущен', async () => {
    const errors: string[] = [];
    const defs = await snapshotDefinitions(
      [obj('dbo.a')],
      async () => {
        throw new Error('connection refused');
      },
      errors,
    );
    expect(defs).toEqual([]);
    expect(errors).toEqual(['snapshot: dbo.a: connection refused']);
  });
});

describe('buildUserPrompt', () => {
  it('CODE: хост пишет заголовок, LLM — только тело', () => {
    const p = buildUserPrompt('AI.CODER.JUNIOR', 'журнал', 'CODE', 'ISSUE 1', 1);
    expect(p).toContain('stamped by the host');
    expect(p).toContain('only the section body');
    expect(p).not.toContain('[fd-from:: AI.CODER.JUNIOR]');
    expect(p).not.toContain('Напиши раздел «# CODE 1»');
  });

  it('REVIEW подсказывает вложенные ## BUG N и роль ревьюера', () => {
    const p = buildUserPrompt('AI.REVIEWER', 'журнал', 'REVIEW', 'CODE 1', 2);
    expect(p).toContain('## BUG N');
    expect(p).toContain('AI.CODER.SENIOR');
    expect(p).toContain('stamped by the host');
  });

  it('FIX подсказывает вложенные заголовки и fd-to:: AI.REVIEWER', () => {
    const p = buildUserPrompt('AI.CODER.SENIOR', 'журнал', 'FIX', 'REVIEW 1#BUG 1', 2);
    expect(p).toContain('AI.CODER.SENIOR');
    expect(p).toContain('fd-to:: AI.REVIEWER');
    expect(p).toContain('stamped by the host');
  });

  it('accept-ответ НЕ `+` (отказ) — НЕ велит писать DONE от AI, а вернуть человеку', () => {
    const p = buildUserPrompt('AI.ANALYST', 'журнал', null, 'ANSWERS 1#A 1', 2, { acceptAnswer: false });
    expect(p).toContain('rejection → QUESTIONS to the human');
    expect(p).not.toContain('отказ → DONE');
    expect(p).toContain('the human sets DONE themselves');
  });

  it('accept-ответ `+` — передать задание дальше (ISSUE)', () => {
    const p = buildUserPrompt('AI.ANALYST', 'журнал', null, 'ANSWERS 1#A 1', 2, { acceptAnswer: true });
    expect(p).toContain('Pass the task forward — write `# ISSUE` with `fd-to:: AI.CODER`');
  });
});

describe('nowStamp', () => {
  it('каноничный ISO8601 без миллисекунд', () => {
    const s = nowStamp(() => new Date('2026-11-23T10:20:30.456Z'));
    expect(s).toBe('2026-11-23T10:20:30Z');
  });
});

describe('stampHeader', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  it('CODE — заголовок + все свойства (fd-from, fd-createdAt, fd-to, fd-reply)', () => {
    const h = stampHeader('CODE', 'AI.CODER.JUNIOR', 2, ['ISSUE 3'], now);
    expect(h).toBe(
      '# CODE 2\n[fd-from:: AI.CODER.JUNIOR] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.REVIEWER] [fd-reply:: [[#ISSUE 3]]]\n\n',
    );
  });

  it('REVIEW — закрывает дугу детерминированно (fd-from + fd-reply), FIX — контейнер', () => {
    expect(stampHeader('REVIEW', 'AI.REVIEWER', 1, ['CODE 1'], now)).toBe(
      '# REVIEW 1\n[fd-from:: AI.REVIEWER] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#CODE 1]]]\n\n',
    );
    expect(stampHeader('FIX', 'AI.CODER.SENIOR', 1, ['REVIEW 1#BUG 1'], now)).toBe('# FIX 1\n\n');
  });

  it('REVIEW — список fd-reply закрывает ВСЕ дуги item-FIX (претензия 1)', () => {
    expect(stampHeader('REVIEW', 'AI.REVIEWER', 2, ['FIX 2#BUG 1', 'FIX 2#BUG 2'], now)).toBe(
      '# REVIEW 2\n[fd-from:: AI.REVIEWER] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#FIX 2#BUG 1]] [[#FIX 2#BUG 2]]]\n\n',
    );
  });

  it('null (аналитик сам решает) — пусто, LLM пишет всё', () => {
    expect(stampHeader(null, 'AI.ANALYST', 1, ['ISSUE 1'], now)).toBe('');
  });
});

describe('buildCrash', () => {
  it('маркер без свойств; ошибки и ответ AI — в ~~~-fence', () => {
    const c = buildCrash(['chat.md: broken link: "[[#ISSUE 9]]"'], '## BUG\n[fd-from:: AI.REVIEWER]');
    expect(c).toBe(
      '# CRASH 1\n\nProcess stopped due to an unexpected error. Investigate, fix, delete this section and restart.\n\nErrors:\n\n~~~\nchat.md: broken link: "[[#ISSUE 9]]"\n~~~\n\nAI response that caused the errors:\n\n~~~\n## BUG\n[fd-from:: AI.REVIEWER]\n~~~',
    );
  });

  it('без ответа AI — только ошибки, подписи «Ответ AI» нет', () => {
    const c = buildCrash(['ошибка']);
    expect(c).toContain('# CRASH 1');
    expect(c).toContain('~~~\nошибка\n~~~');
    expect(c).not.toContain('Ответ AI');
  });

  it('без ошибок и ответа — только маркер и подсказка', () => {
    const c = buildCrash([]);
    expect(c).toContain('# CRASH 1');
    expect(c).not.toContain('~~~');
  });

  it('адаптивный fence: серия ~ в ответе AI не закрывает ограду преждевременно', () => {
    const c = buildCrash(['ошибка'], 'внутри ~~~~ и ещё ~~~~~~');
    // fence длиннее самой длинной серии ~ (6) → 7 тильд, иначе «~~~~~~» закрыл бы ограду.
    expect(c).toContain('~~~~~~~\nвнутри ~~~~ и ещё ~~~~~~\n~~~~~~~');
  });
});

describe('stripL1Headers', () => {
  it('срезает L1-заголовки вне fence; ## и тело остаются', () => {
    const out = stripL1Headers('описание\n# ISSUE 7\n[fd-from:: AI.CODER.JUNIOR]\n\n## BUG 1\nтекст');
    expect(out).not.toContain('# ISSUE 7');
    expect(out).toContain('## BUG 1');
    expect(out).toContain('описание');
    expect(out).toContain('текст');
  });

  it('не трогает # внутри ```-fence (SQL-комментарий)', () => {
    const out = stripL1Headers('```sql\n# это комментарий\nSELECT 1\n```\nпосле');
    expect(out).toContain('# это комментарий');
    expect(out).toContain('после');
  });

  it('не трогает # внутри ~~~-fence, но срезает снаружи', () => {
    const out = stripL1Headers('~~~\n# внутри\n~~~\n# снаружи');
    expect(out).toContain('# внутри');
    expect(out).not.toContain('# снаружи');
  });

  it('отступ 4 пробела — не заголовок (не срезается)', () => {
    const out = stripL1Headers('    # не заголовок\nтекст');
    expect(out).toContain('# не заголовок');
  });

  it('голый # — L1-заголовок, срезается', () => {
    const out = stripL1Headers('#\nтекст');
    expect(out).not.toContain('#');
    expect(out).toContain('текст');
  });

  it('#### (4 #) — не заголовок ATX (HEADING_RE — до 3), не срезается', () => {
    const out = stripL1Headers('#### x\nтекст');
    expect(out).toContain('#### x');
  });

  it('fence закрывается только маркером той же/большей длины', () => {
    const out = stripL1Headers('`````\n```\n# внутри\n`````\n# снаружи');
    expect(out).toContain('# внутри');
    expect(out).not.toContain('# снаружи');
  });
});

describe('hasHeadings', () => {
  it('L2-заголовок вне fence — true', () => {
    expect(hasHeadings('текст\n## BUG 1\nещё')).toBe(true);
  });

  it('L1-заголовок — true', () => {
    expect(hasHeadings('# ISSUE 1\nтекст')).toBe(true);
  });

  it('обычный текст без заголовков — false', () => {
    expect(hasHeadings('просто текст\nещё строка')).toBe(false);
  });

  it('заголовок внутри fence — false', () => {
    expect(hasHeadings('```sql\n# комментарий\nSELECT 1\n```')).toBe(false);
  });
});

describe('stampRoleFields', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  it('REVIEW: добавляет fd-from/fd-createdAt, сохраняет fd-to/fd-reply, каноничный порядок', () => {
    const body = '## BUG 1\n[fd-to:: AI.CODER.SENIOR] [fd-reply:: [[#CODE 1]]]\n\nописание бага';
    const out = stampRoleFields(body, 'AI.REVIEWER', now);
    expect(out).toBe(
      '## BUG 1\n[fd-from:: AI.REVIEWER] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.CODER.SENIOR] [fd-reply:: [[#CODE 1]]]\n\nописание бага',
    );
  });

  it('перезаписывает неверные fd-from/fd-createdAt, написанные LLM', () => {
    const body = '## BUG 1\n[fd-from:: AI.WRITER] [fd-createdAt:: 2000-01-01T00:00:00Z] [fd-to:: AI.CODER.SENIOR]\n\nбаг';
    const out = stampRoleFields(body, 'AI.REVIEWER', now);
    expect(out).toContain('[fd-from:: AI.REVIEWER]');
    expect(out).toContain('[fd-createdAt:: 2026-11-23T10:20:30Z]');
    expect(out).not.toContain('AI.WRITER');
    expect(out).not.toContain('2000-01-01');
  });

  it('контейнер без свойств и тела не получает fd-from/fd-createdAt', () => {
    const out = stampRoleFields('# ANSWERS 1', 'AI.ANALYST', now);
    expect(out).toBe('# ANSWERS 1');
  });

  it('null-кейс: L1 (fd-reply) и вложенный ## Q (fd-to) оба получают поля', () => {
    const body = '# QUESTIONS 1\n[fd-reply:: [[#ISSUE 1]]]\n\n## Q 1\n[fd-to:: HUMAN.ANALYST]\n\nвопрос';
    const out = stampRoleFields(body, 'AI.ANALYST', now);
    expect(out).toBe(
      '# QUESTIONS 1\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#ISSUE 1]]]\n\n## Q 1\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.ANALYST]\n\nвопрос',
    );
  });

  it('пустой текст возвращается как есть', () => {
    expect(stampRoleFields('', 'AI.REVIEWER', now)).toBe('');
    expect(stampRoleFields('  \n', 'AI.REVIEWER', now)).toBe('  \n');
  });
});

describe('stampQuestions', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  it('business → HUMAN.ANALYST; убирает fd-domain и написанный моделью fd-to', () => {
    const body = '# QUESTIONS 1\n[fd-reply:: [[#ISSUE 1]]]\n\n## Q 1\n[fd-domain:: business]\n[fd-to:: AI.WRITER]\n\nвопрос';
    const { text, errors } = stampQuestions(body, 'AI.ANALYST', now);
    expect(errors).toEqual([]);
    expect(text).toBe(
      '# QUESTIONS 1\n[fd-reply:: [[#ISSUE 1]]]\n\n## Q 1\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.ANALYST]\n\nвопрос',
    );
  });

  it('technical → HUMAN.CODER, general → HUMAN.GENERAL', () => {
    const body = '# QUESTIONS 1\n\n## Q 1\n[fd-domain:: technical]\n\nтип поля?\n\n## Q 2\n[fd-domain:: general]\n\nа это?\n';
    const { text, errors } = stampQuestions(body, 'AI.ANALYST', now);
    expect(errors).toEqual([]);
    expect(text).toContain('[fd-to:: HUMAN.CODER]');
    expect(text).toContain('[fd-to:: HUMAN.GENERAL]');
    expect(text).not.toContain('fd-domain');
  });

  it('отсутствующий маркер — general (HUMAN.GENERAL), не ошибка', () => {
    const { text, errors } = stampQuestions('# QUESTIONS 1\n\n## Q 1\n\nвопрос', 'AI.ANALYST', now);
    expect(errors).toEqual([]);
    expect(text).toContain('[fd-to:: HUMAN.GENERAL]');
    expect(text).not.toContain('fd-domain');
  });

  it('невалидный маркер — general (HUMAN.GENERAL), не ошибка', () => {
    const { text, errors } = stampQuestions('# QUESTIONS 1\n\n## Q 1\n[fd-domain:: biz]\n\nвопрос', 'AI.ANALYST', now);
    expect(errors).toEqual([]);
    expect(text).toContain('[fd-to:: HUMAN.GENERAL]');
    expect(text).not.toContain('fd-domain');
  });

  it('L1-контейнер: вычищает fd-to модели и ставит каноничный fd-reply по replyAddr', () => {
    const body = '# QUESTIONS 1\n[fd-to:: HUMAN.*]\n[fd-reply:: ISSUE 1]\n\n## Q 1\n[fd-domain:: technical]\n\nтип поля?';
    const { text, errors } = stampQuestions(body, 'AI.ANALYST', now, 'ISSUE 1');
    expect(errors).toEqual([]);
    expect(text).not.toContain('HUMAN.*');
    expect(text).toContain('[fd-reply:: [[#ISSUE 1]]]');
    expect(text).not.toContain('[fd-reply:: ISSUE 1]');
    expect(text).toContain('[fd-to:: HUMAN.CODER]');
  });

  it('неканоничный подзаголовок (## Анализ N вместо ## Q N) — ошибка', () => {
    const { errors } = stampQuestions('# QUESTIONS 1\n\n## Анализ 1\n[fd-domain:: business]\n\nтекст', 'AI.ANALYST', now);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('is not a question');
  });

  it('QUESTIONS без ## Q n — ошибка', () => {
    const { errors } = stampQuestions('# QUESTIONS 1\n\nпросто текст', 'AI.ANALYST', now);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('no "## Q n"');
  });

  it('## Q n внутри REVIEW (гейт) не трогается', () => {
    const body = '# REVIEW 1\n\n## Q 1\n[fd-domain:: business]\n\nпродолжать?\n';
    const { text, errors } = stampQuestions(body, 'AI.REVIEWER', now);
    expect(errors).toEqual([]);
    expect(text).toContain('[fd-domain:: business]');
  });

  it('пустой текст возвращается как есть', () => {
    expect(stampQuestions('', 'AI.ANALYST', now)).toEqual({ text: '', errors: [] });
  });
});

describe('answersSkeleton', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  it('генерирует # ANSWERS с пустым ## A n под каждый вопрос (fd-from = fd-to вопроса, fd-to = AI.ANALYST)', () => {
    const section = [
      '# QUESTIONS 1', '',
      '## Q 1',
      '[fd-from:: AI.ANALYST] [fd-to:: HUMAN.ANALYST]',
      '', 'вопрос 1', '',
      '## Q 2',
      '[fd-from:: AI.ANALYST] [fd-to:: HUMAN.CODER]',
      '', 'вопрос 2',
    ].join('\n');
    expect(answersSkeleton(section, textToStructure('', true), now)).toBe(
      [
        '# ANSWERS 1', '',
        '## A 1',
        '[fd-from:: HUMAN.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 1#Q 1]]] [fd-state:: draft]',
        '',
        '## A 2',
        '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 1#Q 2]]] [fd-state:: draft]',
        '',
      ].join('\n'),
    );
  });

  it('не QUESTIONS → null', () => {
    expect(answersSkeleton('# ISSUE 1\n\nbody', textToStructure('', true), now)).toBeNull();
  });

  it('QUESTIONS без ## Q n → null', () => {
    expect(answersSkeleton('# QUESTIONS 1\n\nтекст', textToStructure('', true), now)).toBeNull();
  });

  it('номер ANSWERS продолжает нумерацию существующего журнала', () => {
    const journal = textToStructure('# ANSWERS 1\n\n## A 1\n[fd-from:: HUMAN.ANALYST]\n\nтело', true);
    const section = '# QUESTIONS 2\n\n## Q 1\n[fd-from:: AI.ANALYST] [fd-to:: HUMAN.GENERAL]\n\nвопрос';
    expect(answersSkeleton(section, journal, now)).toContain('# ANSWERS 2\n');
  });
});

describe('stampFixItem', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  it('формирует подзаголовок и все свойства по дуге; модель — только тело', () => {
    const out = stampFixItem('исправлено: добавлен индекс', 'AI.CODER.SENIOR', 2, 'REVIEW 1#BUG 3', now);
    expect(out).toBe(
      '# FIX 2\n\n## BUG 3\n[fd-from:: AI.CODER.SENIOR] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.REVIEWER] [fd-reply:: [[#REVIEW 1#BUG 3]]]\n\nисправлено: добавлен индекс',
    );
  });

  it('дуга без подзаголовка (L1 REVIEW) — fallback ставит fd-reply на L1-дугу (R10)', () => {
    const out = stampFixItem('исправлено: добавлен индекс', 'AI.CODER.SENIOR', 1, 'REVIEW 1', now);
    expect(out).toBe(
      '# FIX 1\n\n[fd-from:: AI.CODER.SENIOR] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.REVIEWER] [fd-reply:: [[#REVIEW 1]]]\n\nисправлено: добавлен индекс',
    );
  });
});

describe('buildUserPrompt: fixMode/item', () => {
  const journal = '# ISSUE 1\n\nb\n';

  it('item — инструкция «только тело», без вложенных заголовков, дуга одна', () => {
    const p = buildUserPrompt('AI.CODER.SENIOR', journal, 'FIX', 'REVIEW 1#BUG 2', 1, { fixMode: 'item' });
    expect(p).toContain('only the fix body');
    expect(p).not.toContain('Write nested headings');
    expect(p).toContain('answers the arc "REVIEW 1#BUG 2"');
  });

  it('bulk — инструкция вложенных заголовков и «все замечания», без фокуса на одну дугу', () => {
    const p = buildUserPrompt('AI.CODER.SENIOR', journal, 'FIX', 'REVIEW 1', 1, { fixMode: 'bulk' });
    expect(p).toContain('Write nested headings');
    expect(p).not.toContain('only the fix body');
    expect(p).toContain('ALL open findings');
    expect(p).not.toContain('answers the arc');
  });

  it('item + справка — справка попадает в промпт', () => {
    const ref = 'Замечание «BUG 1»:\n\n## BUG 1\n[fd-from:: AI.REVIEWER]';
    const p = buildUserPrompt('AI.CODER.SENIOR', journal, 'FIX', 'REVIEW 1#BUG 2', 1, { fixMode: 'item', fixReference: ref });
    expect(p).toContain('Reference');
    expect(p).toContain('Замечание «BUG 1»');
    expect(p).toContain(ref);
  });

  it('item без справки — секции «Справка» нет', () => {
    const p = buildUserPrompt('AI.CODER.SENIOR', journal, 'FIX', 'REVIEW 1#BUG 2', 1, { fixMode: 'item' });
    expect(p).not.toContain('Reference');
  });
});

describe('buildUserPrompt: accept-политика', () => {
  const journal = '# ANSWERS 1\n\n## A 1\n[fd-from:: HUMAN.ANALYST]\n\n+\n';

  it('accept (`+`) — «передай дальше», не «разбери»', () => {
    const p = buildUserPrompt('AI.ANALYST', journal, null, 'ANSWERS 1#A 1', 1, { acceptAnswer: true });
    expect(p).toContain('deterministic accept');
    expect(p).toContain('Pass the task forward');
    expect(p).not.toContain('Process it');
  });

  it('не accept — «разбери», правило «только `+`»', () => {
    const p = buildUserPrompt('AI.ANALYST', journal, null, 'ANSWERS 1#A 1', 1, { acceptAnswer: false });
    expect(p).toContain('Process it');
    expect(p).toContain('Accept is only exactly `+`');
    expect(p).not.toContain('deterministic accept');
  });

  it('без acceptAnswer (ISSUE к аналитику) — старая инструкция', () => {
    const p = buildUserPrompt('AI.ANALYST', journal, null, 'ISSUE 1', 1);
    expect(p).toContain('Choose the section yourself');
    expect(p).not.toContain('accept');
  });
});

describe('toolCallVerdict', () => {
  const allowed = new Set(['execSql', 'getDdl']);

  it('недозволенный — forbid и в обычном, и в dry-run', () => {
    expect(toolCallVerdict('drop_table', allowed, false)).toBe('forbid');
    expect(toolCallVerdict('drop_table', allowed, true)).toBe('forbid');
  });

  it('execSql в dry-run — skip (БД не трогаем)', () => {
    expect(toolCallVerdict('execSql', allowed, true)).toBe('skip');
  });

  it('execSql в обычном режиме — execute', () => {
    expect(toolCallVerdict('execSql', allowed, false)).toBe('execute');
  });

  it('дозволенный read-only в dry-run — execute', () => {
    expect(toolCallVerdict('getDdl', allowed, true)).toBe('execute');
  });
});

describe('numberL1Headers (R13)', () => {
  const empty = textToStructure('', true);
  const withIssue3 = textToStructure('# ISSUE 3\n\nx\n', true);

  it('голый L1 получает номер', () => {
    expect(numberL1Headers('# ISSUE\n\ntext\n', empty)).toBe('# ISSUE 1\n\ntext\n');
  });

  it('уже нумерованный L1 пере-нумеруется (с учётом существующих)', () => {
    expect(numberL1Headers('# ISSUE 3\n\nx\n', withIssue3)).toBe('# ISSUE 4\n\nx\n');
  });

  it('несколько одноимённых L1 — разные последовательные номера', () => {
    expect(numberL1Headers('# ISSUE\n\na\n# ISSUE\n\nb\n', empty)).toBe('# ISSUE 1\n\na\n# ISSUE 2\n\nb\n');
  });

  it('QUESTIONS нумеруется отдельно от ISSUE', () => {
    expect(numberL1Headers('# ISSUE\n\na\n# QUESTIONS\n\nq\n', empty)).toBe('# ISSUE 1\n\na\n# QUESTIONS 1\n\nq\n');
  });

  it('строки-примеры внутри fence не трогаются', () => {
    const text = '```sql\n# ISSUE 99\n```\n# ISSUE\n\nx\n';
    expect(numberL1Headers(text, empty)).toBe('```sql\n# ISSUE 99\n```\n# ISSUE 1\n\nx\n');
  });

  it('не-ISSUE/QUESTIONS L1 остаётся без номера (R4 валидирует тип отдельно)', () => {
    expect(numberL1Headers('# CODE 5\n\nx\n', empty)).toBe('# CODE 5\n\nx\n');
  });
});

describe('hasOpenFence (R4)', () => {
  it('закрытый fence — false', () => {
    expect(hasOpenFence('```sql\nSELECT 1\n```\n')).toBe(false);
  });

  it('незакрытый fence — true', () => {
    expect(hasOpenFence('```sql\nSELECT 1\n')).toBe(true);
  });

  it('без fence — false', () => {
    expect(hasOpenFence('# ISSUE 1\n\ntext\n')).toBe(false);
  });

  it('~~~ тоже ловится', () => {
    expect(hasOpenFence('~~~\ncode\n')).toBe(true);
  });
});

describe('readLatestSnapshot (R7)', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fd-snap-'));
    await mkdir(join(dir, 'snapshots', '1'), { recursive: true });
    await mkdir(join(dir, 'snapshots', '2'), { recursive: true });
    await mkdir(join(dir, 'snapshots', 'baseline'), { recursive: true });
    await writeFile(join(dir, 'snapshots', '1', 'a.sql'), 'CREATE PROCEDURE a\n');
    await writeFile(join(dir, 'snapshots', '2', 'b.sql'), 'CREATE PROCEDURE b\n');
    await writeFile(join(dir, 'snapshots', '2', 'c.sql'), 'CREATE PROCEDURE c\n');
    await writeFile(join(dir, 'snapshots', 'baseline', 'z.sql'), 'CREATE PROCEDURE z\n');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('нет snapshots/ — null', async () => {
    const d2 = await mkdtemp(join(tmpdir(), 'fd-nosnap-'));
    try {
      await expect(readLatestSnapshot(d2)).resolves.toBeNull();
    } finally {
      await rm(d2, { recursive: true, force: true });
    }
  });

  it('берёт максимальный числовой каталог, baseline не считается', async () => {
    const out = await readLatestSnapshot(dir);
    expect(out).not.toBeNull();
    expect(out).toContain('### b.sql');
    expect(out).toContain('### c.sql');
    expect(out).not.toContain('a.sql');
    expect(out).not.toContain('z.sql');
  });

  it('порядок файлов детерминирован (сортировка)', async () => {
    const out = await readLatestSnapshot(dir);
    expect(out).not.toBeNull();
    expect(out!.indexOf('### b.sql')).toBeLessThan(out!.indexOf('### c.sql'));
  });
});

describe('buildUserPrompt: REVIEW (R7/R9)', () => {
  const journal = '# CODE 1\n\nx\n';

  it('одиночная дуга — предупреждение «несколько дуг» не выводится', () => {
    const p = buildUserPrompt('AI.REVIEWER', journal, 'REVIEW', 'CODE 1', 1, { reviewAddrs: ['CODE 1'] });
    expect(p).not.toContain('several arcs');
  });

  it('несколько дуг — предупреждение со списком адресов', () => {
    const p = buildUserPrompt('AI.REVIEWER', journal, 'REVIEW', 'CODE 1', 1, { reviewAddrs: ['CODE 1', 'FIX 1'] });
    expect(p).toContain('several arcs');
    expect(p).toContain('"CODE 1"');
    expect(p).toContain('"FIX 1"');
  });

  it('снимок попадает в промпт REVIEW', () => {
    const snap = '### dbo.sp_a.sql\nCREATE PROCEDURE dbo.sp_a\n';
    const p = buildUserPrompt('AI.REVIEWER', journal, 'REVIEW', 'CODE 1', 1, { snapshotText: snap });
    expect(p).toContain('Current DB snapshot');
    expect(p).toContain(snap);
  });

  it('без снимка — секции «Актуальный снимок» нет', () => {
    const p = buildUserPrompt('AI.REVIEWER', journal, 'REVIEW', 'CODE 1', 1);
    expect(p).not.toContain('Current DB snapshot');
  });
});

describe('канон: ТЗ-артефакты и подтверждение', () => {
  const now = () => new Date('2026-11-23T10:20:30.456Z');

  // Полный журнал на этапе «подтверждение дано»: вопросы-подтверждения + ответы `+`.
  const confirmedJournal = [
    '# ISSUE 1',
    '[fd-from:: AI.WRITER] [fd-createdAt:: 2026-11-23T10:00:00Z] [fd-to:: AI.ANALYST]',
    '',
    'постановка',
    '',
    '# QUESTIONS 3',
    '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#ISSUE 1]]]',
    '',
    '## Q 1',
    '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.ANALYST]',
    '',
    'Аналитическое ТЗ подготовлено в файле [[issue-dom]]. Если всё устраивает — пришлите `+`.',
    '',
    '## Q 2',
    '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.CODER]',
    '',
    'Техническое задание подготовлено в файле [[issue-app]]. Если всё устраивает — пришлите `+`.',
    '',
    '# ANSWERS 3',
    '',
    '## A 1',
    '[fd-from:: HUMAN.ANALYST] [fd-createdAt:: 2026-11-23T10:21:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 3#Q 1]]]',
    '',
    '+',
    '',
    '## A 2',
    '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T10:21:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 3#Q 2]]]',
    '',
    '+',
    '',
  ].join('\n');

  describe('confirmationQuestionAddrs', () => {
    it('находит вопросы, ссылающиеся на файлы ТЗ', () => {
      const c = textToStructure(confirmedJournal, true);
      expect(confirmationQuestionAddrs(c)).toEqual(['QUESTIONS 3#Q 1', 'QUESTIONS 3#Q 2']);
    });

    it('обычные вопросы уточнения (без ссылок на ТЗ) — пусто', () => {
      const c = textToStructure(
        '# QUESTIONS 1\n[fd-from:: AI.ANALYST] [fd-to:: AI.ANALYST]\n\n## Q 1\n[fd-from:: AI.ANALYST] [fd-to:: HUMAN.ANALYST]\n\nСколько таблиц?\n',
        true,
      );
      expect(confirmationQuestionAddrs(c)).toEqual([]);
    });

    it('исторический отказ не блокирует: учитывается только ПОСЛЕДНИЙ блок подтверждений', () => {
      // Первый блок подтверждений (QUESTIONS 3) — ответ не `+` (отказ).
      // Второй блок (QUESTIONS 5) — оба `+`. Гейт должен смотреть только на 5-й.
      const j = [
        '# QUESTIONS 3',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#ANSWERS 2#A 1]]]',
        '',
        '## Q 1',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.ANALYST]',
        '',
        'Аналитическое ТЗ подготовлено в файле [[issue-dom]]. Пришлите `+`.',
        '',
        '## Q 2',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: HUMAN.CODER]',
        '',
        'Техническое задание подготовлено в файле [[issue-app]]. Пришлите `+`.',
        '',
        '# ANSWERS 3',
        '',
        '## A 1',
        '[fd-from:: HUMAN.ANALYST] [fd-createdAt:: 2026-11-23T10:21:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 3#Q 1]]]',
        '',
        '+',
        '',
        '## A 2',
        '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T10:21:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 3#Q 2]]]',
        '',
        'нет, есть замечание',
        '',
        '# QUESTIONS 4',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:30:00Z] [fd-reply:: [[#ANSWERS 3#A 2]]]',
        '',
        '## Q 1',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:30:00Z] [fd-to:: HUMAN.CODER]',
        '',
        'Уточнение по замечанию.',
        '',
        '# ANSWERS 4',
        '',
        '## A 1',
        '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T10:31:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 4#Q 1]]]',
        '',
        'ответ',
        '',
        '# QUESTIONS 5',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:40:00Z] [fd-reply:: [[#ANSWERS 4#A 1]]]',
        '',
        '## Q 1',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:40:00Z] [fd-to:: HUMAN.ANALYST]',
        '',
        'Аналитическое ТЗ подготовлено в файле [[issue-dom]]. Пришлите `+`.',
        '',
        '## Q 2',
        '[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:40:00Z] [fd-to:: HUMAN.CODER]',
        '',
        'Техническое задание подготовлено в файле [[issue-app]]. Пришлите `+`.',
        '',
        '# ANSWERS 5',
        '',
        '## A 1',
        '[fd-from:: HUMAN.ANALYST] [fd-createdAt:: 2026-11-23T10:41:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 5#Q 1]]]',
        '',
        '+',
        '',
        '## A 2',
        '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T10:41:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 5#Q 2]]]',
        '',
        '+',
        '',
      ].join('\n');
      const c = textToStructure(j, true);
      expect(confirmationQuestionAddrs(c)).toEqual(['QUESTIONS 5#Q 1', 'QUESTIONS 5#Q 2']);
      expect(confirmationsAccepted(c)).toBe(true);
    });
  });

  describe('answerAddrFor / confirmationsAccepted', () => {
    it('находит ответ `+` на вопрос-подтверждение', () => {
      const c = textToStructure(confirmedJournal, true);
      expect(answerAddrFor(c, 'QUESTIONS 3#Q 1')).toBe('ANSWERS 3#A 1');
      expect(answerAddrFor(c, 'QUESTIONS 3#Q 2')).toBe('ANSWERS 3#A 2');
    });

    it('оба ответа `+` → confirmationsAccepted true', () => {
      const c = textToStructure(confirmedJournal, true);
      expect(confirmationsAccepted(c)).toBe(true);
    });

    it('один ответ не `+` → false', () => {
      const j = confirmedJournal.replace('\n+\n\n## A 2', '\nзамечания\n\n## A 2');
      expect(confirmationsAccepted(textToStructure(j, true))).toBe(false);
    });

    it('ответы неполные → false', () => {
      const j = confirmedJournal.split('\n## A 2')[0];
      expect(confirmationsAccepted(textToStructure(j, true))).toBe(false);
    });
  });

  describe('confirmationsPending', () => {
    it('подтверждения `+` и ответы ещё открыты → true', () => {
      expect(confirmationsPending(textToStructure(confirmedJournal, true))).toBe(true);
    });

    it('после ISSUE-передачи кодеру ответы закрыты → false, хотя confirmationsAccepted остаётся true', () => {
      // После `+`/`+` хост пишет передачу (ISSUE 2) с fd-reply на ANSWERS 3#A 1/A 2 —
      // дуги закрываются. Гейт передачи обязан смотреть на открытость, а не только на `+`.
      const handoff = buildIssueHandoff(textToStructure(confirmedJournal, true), now, 'ru');
      const j = `${confirmedJournal}\n\n${handoff}\n`;
      const c = textToStructure(j, true);
      expect(confirmationsAccepted(c)).toBe(true);
      expect(confirmationsPending(c)).toBe(false);
    });

    it('crash-ответ после `+`/`+` не даёт повторной передачи (регрессия)', () => {
      // Полный сценарий: подтверждение → передача кодеру (ISSUE 2) → кодер падает с
      // вопросом (QUESTIONS 4 от AI.CODER) → человек отвечает (ANSWERS 4 → AI.ANALYST).
      // confirmationsAccepted остаётся true (старые `+` в журнале), но подтверждения
      // давно закрыты ISSUE 2 — повторного detHandoff быть не должно.
      const handoff = buildIssueHandoff(textToStructure(confirmedJournal, true), now, 'ru');
      const j = [
        confirmedJournal,
        handoff,
        '# QUESTIONS 4',
        '[fd-from:: AI.CODER] [fd-createdAt:: 2026-11-23T11:00:00Z] [fd-reply:: [[#ISSUE 2]]]',
        '',
        '## Q 1',
        '[fd-from:: AI.CODER] [fd-createdAt:: 2026-11-23T11:00:00Z] [fd-to:: HUMAN.CODER]',
        '',
        'Кодер вернул ошибку: объект не найден. Исправьте ТЗ, затем ответьте «замечания устранены».',
        '',
        '# ANSWERS 4',
        '',
        '## A 1',
        '[fd-from:: HUMAN.CODER] [fd-createdAt:: 2026-11-23T11:05:00Z] [fd-to:: AI.ANALYST] [fd-reply:: [[#QUESTIONS 4#Q 1]]]',
        '',
        'исправил ТЗ, там было неправильно указано название БД.',
        '',
      ].join('\n');
      const c = textToStructure(j, true);
      expect(confirmationsAccepted(c)).toBe(true);
      expect(confirmationsPending(c)).toBe(false);
    });
  });

  describe('isCoderHandoff', () => {
    it('ISSUE → AI.CODER — передача кодеру', () => {
      const t = '# ISSUE 2\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.CODER]\n\nТЗ в файлах.\n';
      expect(isCoderHandoff(t)).toBe(true);
    });
    it('ISSUE → AI.ANALYST (не кодеру) — false', () => {
      const t = '# ISSUE 1\n[fd-from:: AI.WRITER] [fd-to:: AI.ANALYST]\n\nпостановка\n';
      expect(isCoderHandoff(t)).toBe(false);
    });
    it('QUESTIONS — false', () => {
      const t = '# QUESTIONS 1\n[fd-from:: AI.ANALYST] [fd-to:: AI.ANALYST]\n\n## Q 1\n[fd-from:: AI.ANALYST] [fd-to:: HUMAN.ANALYST]\n\n?\n';
      expect(isCoderHandoff(t)).toBe(false);
    });
  });

  describe('buildConfirmationQuestions', () => {
    const base = textToStructure('# ISSUE 1\n[fd-from:: AI.WRITER] [fd-to:: AI.ANALYST]\n\nпостановка\n', true);
    const t = buildConfirmationQuestions(base, ['ISSUE 1'], now, 'ru');

    it('L1 — QUESTIONS с fd-reply на входную дугу', () => {
      expect(t).toContain('# QUESTIONS 1');
      expect(t).toContain('[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-reply:: [[#ISSUE 1]]]');
    });
    it('несколько дуг — fd-reply на все', () => {
      const multi = buildConfirmationQuestions(base, ['ISSUE 1', 'ANSWERS 1#A 1', 'ANSWERS 1#A 2'], now, 'ru');
      expect(multi).toContain('[fd-reply:: [[#ISSUE 1]] [[#ANSWERS 1#A 1]] [[#ANSWERS 1#A 2]]]');
    });
    it('два вопроса: бизТЗ → HUMAN.ANALYST, техТЗ → HUMAN.CODER', () => {
      expect(t).toContain('## Q 1');
      expect(t).toContain('[fd-to:: HUMAN.ANALYST]');
      expect(t).toContain('## Q 2');
      expect(t).toContain('[fd-to:: HUMAN.CODER]');
    });
    it('текст вопросов ссылается на файлы ТЗ', () => {
      expect(t).toContain('[[issue-dom]]');
      expect(t).toContain('[[issue-app]]');
    });
    it('валидно парсится и распознаётся как подтверждение', () => {
      const c = textToStructure(t, true);
      expect(confirmationQuestionAddrs(c)).toEqual(['QUESTIONS 1#Q 1', 'QUESTIONS 1#Q 2']);
    });
  });

  describe('buildIssueHandoff', () => {
    const c = textToStructure(confirmedJournal, true);
    const t = buildIssueHandoff(c, now, 'ru');

    it('ISSUE → AI.CODER с ссылками на оба ТЗ', () => {
      expect(t).toContain('# ISSUE 2');
      expect(t).toContain('[fd-to:: AI.CODER]');
      expect(t).toContain('[[issue-dom]]');
      expect(t).toContain('[[issue-app]]');
    });
    it('fd-reply закрывает оба подтверждающих ответа', () => {
      expect(t).toContain('[fd-reply:: [[#ANSWERS 3#A 1]] [[#ANSWERS 3#A 2]]]');
    });
    it('не содержит полного текста ТЗ (только ссылки)', () => {
      expect(t).not.toContain('Аналитическое ТЗ подготовлено');
    });
  });

  describe('shouldGenerateTaskSpecs', () => {
    const handoff = '# ISSUE 2\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.CODER]\n\n[[issue-dom]] [[issue-app]]';
    const freeMove = '# ISSUE 2\n[fd-from:: AI.ANALYST] [fd-createdAt:: 2026-11-23T10:20:30Z] [fd-to:: AI.CODER]\n\nпередаю задачу';

    it('свободный ход модели ISSUE → AI.CODER (detHandoff null, ТЗ ещё нет) — перехват да', () => {
      expect(shouldGenerateTaskSpecs(null, null, false, freeMove, false)).toBe(true);
    });
    it('детерминированная передача (detHandoff не-null) — перехват НЕ срабатывает', () => {
      expect(shouldGenerateTaskSpecs(handoff, null, false, handoff, false)).toBe(false);
    });
    it('dry-run — перехвата нет', () => {
      expect(shouldGenerateTaskSpecs(null, null, true, freeMove, false)).toBe(false);
    });
    it('не свободный ход (секция не null) — перехвата нет', () => {
      expect(shouldGenerateTaskSpecs(null, 'CODE', false, freeMove, false)).toBe(false);
    });
    it('ТЗ уже существуют (specsReady) — повторная передача НЕ перегенерирует', () => {
      expect(shouldGenerateTaskSpecs(null, null, false, freeMove, true)).toBe(false);
    });
  });

  describe('buildCrashQuestions', () => {
    const c = textToStructure('# ISSUE 1\n[fd-from:: AI.ANALYST] [fd-to:: AI.CODER]\n\nТЗ в файлах.\n', true);
    const t = buildCrashQuestions(
      c,
      now,
      ['AdventureWorks.Production.v_a: database "AdventureWorks" does not match connection "AdventureWorks2022"'],
      'ISSUE 1',
    );

    it('QUESTIONS от кодера (fd-from:: AI.CODER) → HUMAN.CODER', () => {
      expect(t).toContain('# QUESTIONS 1');
      expect(t).toContain('[fd-from:: AI.CODER]');
      expect(t).toContain('[fd-to:: HUMAN.CODER]');
      expect(t).not.toContain('[fd-from:: AI.ANALYST]');
    });
    it('fd-reply закрывает входную дугу кодера', () => {
      expect(t).toContain('[fd-reply:: [[#ISSUE 1]]]');
    });
    it('текст ошибки попадает в тело вопроса', () => {
      expect(t).toContain('AdventureWorks.Production.v_a');
    });
    it('в теле ТОЛЬКО факт ошибки — без инструкции «проанализируй и реши»', () => {
      expect(t).not.toContain('Проанализируй');
      expect(t).not.toContain('Analyze and decide');
    });
    it('структура: контейнер QUESTIONS + единственный ## Q 1 (без Q 2)', () => {
      expect(t).toContain('## Q 1');
      expect(t).not.toContain('## Q 2');
    });
    it('answers-skeleton строит из него заготовку ANSWERS → HUMAN.CODER (draft)', () => {
      const skel = answersSkeleton(t, textToStructure('', true), now);
      expect(skel).not.toBeNull();
      expect(skel).toContain('# ANSWERS 1');
      expect(skel).toContain('[fd-from:: HUMAN.CODER]');
      expect(skel).toContain('[fd-to:: AI.ANALYST]');
      expect(skel).toContain('[fd-state:: draft]');
    });
  });
});
