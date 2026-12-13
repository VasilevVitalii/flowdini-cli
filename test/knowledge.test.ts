import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/knowledge.js';

let root: string;
const kb = () => join(root, 'knowledge');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fd-kb-'));
  await mkdir(join(kb(), 'subsystems', 'sales', 'data'), { recursive: true });
  await mkdir(join(kb(), 'common'), { recursive: true });
  await writeFile(join(kb(), 'whoiam.md'), 'Кто мы: команда flowdini.\nПроект про БД.\n');
  await writeFile(join(kb(), 'debt.md'), 'Принятый долг: протухание отложено.\n');
  await writeFile(join(kb(), 'agrees.md'), 'Соглашение: пишет только человек.\n');
  await writeFile(join(kb(), 'common', 'notes.md'), 'Общая заметка про flowdini.\n');
  await writeFile(join(kb(), 'subsystems', 'sales', 'whoiam.md'), 'Подсистема Sales.\nТаблица SalesOrder.\n');
  await writeFile(join(kb(), 'subsystems', 'sales', 'debt.md'), 'Долг Sales: legacy-индекс.\n');
  await writeFile(join(kb(), 'subsystems', 'sales', 'data', 'invariant.md'), 'Инвариант: order_id уникален.\n');
  await writeFile(join(root, 'outside.md'), 'Секрет вне knowledge.\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('KnowledgeService.embedLines', () => {
  it('врезает SPEC context и fd-knowledge блоками', async () => {
    const lines = await new KnowledgeService(kb()).embedLines(
      'AI.REVIEWER',
      ['whoiam.md'],
      ['subsystems/sales/whoiam.md'],
    );
    const text = lines.join('\n');
    expect(text).toContain('Context from "whoiam.md":');
    expect(text).toContain('команда flowdini');
    expect(text).toContain('Подсистема Sales.');
  });

  it('нечитаемый обязательный context → throw (fail-closed)', async () => {
    await expect(
      new KnowledgeService(kb()).embedLines('AI.REVIEWER', ['nope.md'], []),
    ).rejects.toThrow(/SPEC context "nope\.md" is unreadable/);
  });

  it('fd-knowledge вне knowledgeRoot — молча пропускается', async () => {
    const lines = await new KnowledgeService(kb()).embedLines('AI.CODER.JUNIOR', [], ['../outside.md']);
    expect(lines).toEqual([]);
  });

  it('отсутствующий fd-knowledge — молча пропускается', async () => {
    const lines = await new KnowledgeService(kb()).embedLines('AI.CODER.JUNIOR', [], ['missing.md']);
    expect(lines).toEqual([]);
  });

  it('пустые обе части, не-ревьювер → пустой результат', async () => {
    expect(await new KnowledgeService(kb()).embedLines('AI.CODER.JUNIOR', [], [])).toEqual([]);
  });

  it('ревьювер без context/knowledge получает структурный набор', async () => {
    const lines = await new KnowledgeService(kb()).embedLines('AI.REVIEWER', [], []);
    const text = lines.join('\n');
    expect(text).toContain('Context from "whoiam.md":');
    expect(text).toContain('Принятый долг: протухание отложено.');
    expect(text).toContain('Общая заметка про flowdini.');
    expect(text).toContain('Инвариант: order_id уникален.');
  });

  it('context-файл, входящий в структурный набор, не дублируется', async () => {
    const text = (await new KnowledgeService(kb()).embedLines('AI.REVIEWER', ['whoiam.md'], [])).join('\n');
    expect(text.match(/Context from "whoiam\.md":/g)).toHaveLength(1);
  });
});

describe('KnowledgeService.structuredSet', () => {
  it('не-ревьювер → пусто', async () => {
    expect(await new KnowledgeService(kb()).structuredSet('AI.CODER.JUNIOR')).toEqual([]);
  });

  it('ревьювер → корень + common + подсистемы + data, детерминированный порядок', async () => {
    expect(await new KnowledgeService(kb()).structuredSet('AI.REVIEWER')).toEqual([
      'whoiam.md',
      'debt.md',
      'agrees.md',
      'common/notes.md',
      'subsystems/sales/whoiam.md',
      'subsystems/sales/debt.md',
      'subsystems/sales/data/invariant.md',
    ]);
  });

  it('INSTANCE-ревьювер тоже покрывается', async () => {
    expect((await new KnowledgeService(kb()).structuredSet('AI.REVIEWER.SENIOR')).length).toBeGreaterThan(0);
  });

  it('несуществующий корень → пусто', async () => {
    expect(await new KnowledgeService(join(root, 'no-such')).structuredSet('AI.REVIEWER')).toEqual([]);
  });
});

describe('KnowledgeService.readGuarded', () => {
  it('читает файл внутри knowledge', async () => {
    expect(await new KnowledgeService(kb()).readGuarded('whoiam.md')).toContain('команда flowdini');
  });

  it('путь вне knowledge (../) → null', async () => {
    expect(await new KnowledgeService(kb()).readGuarded('../outside.md')).toBeNull();
  });

  it('отсутствующий файл → null', async () => {
    expect(await new KnowledgeService(kb()).readGuarded('missing.md')).toBeNull();
  });

  it('каталог → null (isFile)', async () => {
    expect(await new KnowledgeService(kb()).readGuarded('subsystems')).toBeNull();
  });

  it('несуществующий корень → null', async () => {
    expect(await new KnowledgeService(join(root, 'no-such')).readGuarded('x.md')).toBeNull();
  });
});

describe('KnowledgeService.search', () => {
  it('находит подстроку по всем .md-заметкам', async () => {
    const hits = await new KnowledgeService(kb()).search('sales');
    expect(hits).toHaveLength(3);
    expect(hits.every((h) => h.file.startsWith('subsystems/sales/'))).toBe(true);
  });

  it('регистронезависимо', async () => {
    expect(await new KnowledgeService(kb()).search('SALES')).toHaveLength(3);
  });

  it('пустой pattern → []', async () => {
    expect(await new KnowledgeService(kb()).search('  ')).toEqual([]);
  });

  it('несуществующий корень → []', async () => {
    expect(await new KnowledgeService(join(root, 'no-such')).search('x')).toEqual([]);
  });
});

describe('KnowledgeService.call', () => {
  it('searchKnowledge возвращает hits', async () => {
    const res = JSON.parse(await new KnowledgeService(kb()).call('searchKnowledge', { pattern: 'flowdini' })) as {
      ok: boolean;
      hits: Array<{ file: string }>;
    };
    expect(res.ok).toBe(true);
    expect(res.hits.some((h) => h.file === 'whoiam.md')).toBe(true);
  });

  it('searchKnowledge без pattern → ok:false', async () => {
    const res = JSON.parse(await new KnowledgeService(kb()).call('searchKnowledge', { pattern: '  ' })) as { ok: boolean };
    expect(res.ok).toBe(false);
  });

  it('неизвестный инструмент → ok:false', async () => {
    const res = JSON.parse(await new KnowledgeService(kb()).call('nope', {})) as { ok: boolean };
    expect(res.ok).toBe(false);
  });
});
