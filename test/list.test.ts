import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isTextFile, listFiles } from '../src/adapters/fs/list.js';

function tmp(): string {
    return mkdtempSync(join(tmpdir(), 'fd-list-'));
}

describe('listFiles', () => {
    it('рекурсивный детерминированный листинг, исключает node_modules/.git', async () => {
        const dir = tmp();
        try {
            writeFileSync(join(dir, 'b.md'), 'x');
            writeFileSync(join(dir, 'a.sql'), 'x');
            mkdirSync(join(dir, 'sub'));
            writeFileSync(join(dir, 'sub', 'c.txt'), 'x');
            mkdirSync(join(dir, 'node_modules'));
            writeFileSync(join(dir, 'node_modules', 'skip.js'), 'x');
            mkdirSync(join(dir, '.git'));
            writeFileSync(join(dir, '.git', 'config'), 'x');
            const r = await listFiles(dir);
            expect(r.ok).toBe(true);
            if (r.ok) expect(r.files).toEqual(['a.sql', 'b.md', 'sub/c.txt']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('исключает артефакты CLI (price.csv, crash.log, *.fd-tmp)', async () => {
        const dir = tmp();
        try {
            writeFileSync(join(dir, 'ok.md'), 'x');
            writeFileSync(join(dir, 'price.csv'), 'x');
            writeFileSync(join(dir, 'crash.log'), 'x');
            writeFileSync(join(dir, '.fd-tmp-ab12cd'), 'x');
            const r = await listFiles(dir);
            expect(r.ok).toBe(true);
            if (r.ok) expect(r.files).toEqual(['ok.md']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('filter ограничивает список (isTextFile)', async () => {
        const dir = tmp();
        try {
            writeFileSync(join(dir, 'a.md'), 'x');
            writeFileSync(join(dir, 'b.js'), 'x');
            const r = await listFiles(dir, isTextFile);
            expect(r.ok).toBe(true);
            if (r.ok) expect(r.files).toEqual(['a.md']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('корень — не каталог → ошибка (не молча пустой листинг)', async () => {
        const dir = tmp();
        try {
            const f = join(dir, 'file.md');
            writeFileSync(f, 'x');
            const r = await listFiles(f);
            expect(r.ok).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('symlinks: "error" → E_TASK_SYMLINK на симлинке в дереве', async () => {
        const dir = tmp();
        const outside = tmp();
        try {
            writeFileSync(join(outside, 'x.md'), 'x');
            symlinkSync(outside, join(dir, 'ln'));
            const r = await listFiles(dir, () => true, { symlinks: 'error' });
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error).toContain('E_TASK_SYMLINK');
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });
});

describe('isTextFile', () => {
    it('конвертируемые расширения', () => {
        expect(isTextFile('a.md')).toBe(true);
        expect(isTextFile('a.yaml')).toBe(true);
        expect(isTextFile('a.json')).toBe(true);
        expect(isTextFile('a.sql')).toBe(true);
        expect(isTextFile('a.docx')).toBe(true);
        expect(isTextFile('a.xlsx')).toBe(true);
    });

    it('неконвертируемые и без расширения', () => {
        expect(isTextFile('a.js')).toBe(false);
        expect(isTextFile('Makefile')).toBe(false);
    });

    it('регистронезависимо', () => {
        expect(isTextFile('a.MD')).toBe(true);
    });
});
