import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { snapshotObjects } from '../src/adapters/snapshot.js';
import type { TFdDbDispatch } from '../src/adapters/db.js';
import type { TSnapshotObject } from '../src/ports/engine-contract.js';

function fakeDb(handlers: Record<string, (args: Record<string, unknown>) => Promise<{ result?: unknown; error?: string }>>): TFdDbDispatch {
    return {
        call: async (tool, args) => {
            const h = handlers[tool];
            if (h === undefined) return { error: `no handler for ${tool}` };
            return h(args);
        },
        close: async () => {},
    };
}

function tmpTask(): string {
    return mkdtempSync(join(tmpdir(), 'fd-snap-'));
}

const obj = (partial: Partial<TSnapshotObject>): TSnapshotObject => ({
    filePath: 'objects/object-0001.md',
    objKind: 'view',
    obj: 'dbo.v_thing',
    action: 'edit',
    ...partial,
});

describe('snapshotObjects', () => {
    it('create → пустой файл, getDdl не зовётся', async () => {
        const task = tmpTask();
        const spy = vi.fn();
        const db = fakeDb({ getDdl: async () => (spy(), { result: { definitions: [] } }) });
        const r = await snapshotObjects(db, task, [obj({ action: 'create' })]);
        expect(r).toEqual({});
        expect(readFileSync(join(task, 'objects/object-0001.md'), 'utf8')).toBe('');
        expect(spy).not.toHaveBeenCalled();
        rmSync(task, { recursive: true, force: true });
    });

    it('edit → pre-change DDL в fenced-блоке, путь schema.name разобран', async () => {
        const task = tmpTask();
        let gotArgs: Record<string, unknown> | undefined;
        const db = fakeDb({
            getDdl: async (args) => {
                gotArgs = args;
                return { result: { definitions: [{ schema: 'dbo', name: 'v_thing', table: null, objectType: 'view', definition: 'CREATE VIEW dbo.v_thing AS SELECT 1' }] } };
            },
        });
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]);
        expect(r).toEqual({});
        expect(gotArgs).toEqual({ name: 'v_thing', objectType: 'view', schema: 'dbo' });
        expect(readFileSync(join(task, 'objects/object-0001.md'), 'utf8')).toBe('```sql\nCREATE VIEW dbo.v_thing AS SELECT 1\n```\n');
        rmSync(task, { recursive: true, force: true });
    });

    it('delete → несколько определений (перегрузки) в отдельных блоках', async () => {
        const task = tmpTask();
        const db = fakeDb({
            getDdl: async () => ({
                result: {
                    definitions: [
                        { schema: 'dbo', name: 'fn_a', table: null, objectType: 'function', definition: 'CREATE FUNCTION dbo.fn_a() ...' },
                        { schema: 'dbo', name: 'fn_a', table: null, objectType: 'function', definition: 'CREATE FUNCTION dbo.fn_a(int) ...' },
                    ],
                },
            }),
        });
        const r = await snapshotObjects(db, task, [obj({ action: 'delete', objKind: 'function', obj: 'dbo.fn_a' })]);
        expect(r).toEqual({});
        const text = readFileSync(join(task, 'objects/object-0001.md'), 'utf8');
        expect(text).toContain('```sql\nCREATE FUNCTION dbo.fn_a() ...\n```');
        expect(text).toContain('```sql\nCREATE FUNCTION dbo.fn_a(int) ...\n```');
        rmSync(task, { recursive: true, force: true });
    });

    it('существующий файл не переснимается, getDdl не зовётся', async () => {
        const task = tmpTask();
        const spy = vi.fn();
        const db = fakeDb({ getDdl: async () => (spy(), { result: { definitions: [] } }) });
        await snapshotObjects(db, task, [obj({ action: 'create' })]); // создаём пустой
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]); // уже есть
        expect(r).toEqual({});
        expect(spy).not.toHaveBeenCalled();
        rmSync(task, { recursive: true, force: true });
    });

    it('несколько объектов: create и edit в одном вызове', async () => {
        const task = tmpTask();
        const db = fakeDb({
            getDdl: async () => ({ result: { definitions: [{ schema: 'dbo', name: 'p_x', table: null, objectType: 'procedure', definition: 'CREATE PROC dbo.p_x AS' }] } }),
        });
        const r = await snapshotObjects(db, task, [
            obj({ filePath: 'objects/object-0001.md', action: 'create' }),
            obj({ filePath: 'objects/object-0002.md', action: 'edit', objKind: 'procedure', obj: 'dbo.p_x' }),
        ]);
        expect(r).toEqual({});
        expect(readFileSync(join(task, 'objects/object-0001.md'), 'utf8')).toBe('');
        expect(readFileSync(join(task, 'objects/object-0002.md'), 'utf8')).toContain('CREATE PROC dbo.p_x AS');
        rmSync(task, { recursive: true, force: true });
    });

    it('getDdl error → error', async () => {
        const task = tmpTask();
        const db = fakeDb({ getDdl: async () => ({ error: 'каталог недоступен' }) });
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]);
        expect(r.error).toContain('dbo.v_thing');
        expect(r.error).toContain('каталог недоступен');
        rmSync(task, { recursive: true, force: true });
    });

    it('объект не найден (пустые definitions) → error', async () => {
        const task = tmpTask();
        const db = fakeDb({ getDdl: async () => ({ result: { definitions: [] } }) });
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]);
        expect(r.error).toContain('не найден');
        rmSync(task, { recursive: true, force: true });
    });

    it('definition недоступен (null) → error', async () => {
        const task = tmpTask();
        const db = fakeDb({
            getDdl: async () => ({ result: { definitions: [{ schema: 'dbo', name: 'v_enc', table: null, objectType: 'view', definition: null }] } }),
        });
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]);
        expect(r.error).toContain('definition недоступен');
        rmSync(task, { recursive: true, force: true });
    });

    it('неподдерживаемый obj-kind → error, getDdl не зовётся', async () => {
        const task = tmpTask();
        const spy = vi.fn();
        const db = fakeDb({ getDdl: async () => (spy(), { result: { definitions: [] } }) });
        const r = await snapshotObjects(db, task, [obj({ action: 'edit', objKind: 'table' })]);
        expect(r.error).toContain('не поддерживается');
        expect(spy).not.toHaveBeenCalled();
        rmSync(task, { recursive: true, force: true });
    });

    it('obj без точки → name как есть, schema не передаётся', async () => {
        const task = tmpTask();
        let gotArgs: Record<string, unknown> | undefined;
        const db = fakeDb({
            getDdl: async (args) => {
                gotArgs = args;
                return { result: { definitions: [{ schema: null, name: 'v_solo', table: null, objectType: 'view', definition: 'CREATE VIEW v_solo AS SELECT 2' }] } };
            },
        });
        const r = await snapshotObjects(db, task, [obj({ obj: 'v_solo' })]);
        expect(r).toEqual({});
        expect(gotArgs).toEqual({ name: 'v_solo', objectType: 'view' });
        expect(readFileSync(join(task, 'objects/object-0001.md'), 'utf8')).toContain('CREATE VIEW v_solo');
        rmSync(task, { recursive: true, force: true });
    });

    it('существующий файл не трогается (содержимое сохраняется)', async () => {
        const task = tmpTask();
        const db = fakeDb({ getDdl: async () => ({ result: { definitions: [] } }) });
        await snapshotObjects(db, task, [obj({ action: 'create' })]);
        const p = join(task, 'objects/object-0001.md');
        expect(existsSync(p)).toBe(true);
        const r = await snapshotObjects(db, task, [obj({ action: 'edit' })]);
        expect(r).toEqual({});
        expect(readFileSync(p, 'utf8')).toBe(''); // не переснят
        rmSync(task, { recursive: true, force: true });
    });
});
