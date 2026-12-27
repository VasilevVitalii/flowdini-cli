import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRealpath, isSafeRelative, resolveInScope } from '../src/adapters/fs/paths.js';

describe('isSafeRelative', () => {
    it('принимает простые относительные имена', () => {
        expect(isSafeRelative('a')).toBe(true);
        expect(isSafeRelative('a/b.md')).toBe(true);
        expect(isSafeRelative('sub/dir/file.sql')).toBe(true);
    });

    it('отклоняет опасные имена', () => {
        expect(isSafeRelative('')).toBe(false);
        expect(isSafeRelative('..')).toBe(false);
        expect(isSafeRelative('../x')).toBe(false);
        expect(isSafeRelative('a/../b')).toBe(false);
        expect(isSafeRelative('a/./b')).toBe(false);
        expect(isSafeRelative('/abs')).toBe(false);
        expect(isSafeRelative('\\abs')).toBe(false);
        expect(isSafeRelative('C:\\x')).toBe(false);
        expect(isSafeRelative('a\\b')).toBe(false);
        expect(isSafeRelative('a\0b')).toBe(false);
    });
});

describe('resolveInScope', () => {
    it('разрешает внутри корня', () => {
        const r = resolveInScope('/root', 'a/b.md');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.path).toBe('/root/a/b.md');
    });

    it('отклоняет выход за корень', () => {
        const r = resolveInScope('/root', '../x');
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error).toContain('E_PATH_OUT_OF_SCOPE');
    });
});

describe('checkRealpath', () => {
    it('симлинк наружу → ошибка скоупа', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fd-path-'));
        const outside = mkdtempSync(join(tmpdir(), 'fd-out-'));
        try {
            const target = join(outside, 'secret.txt');
            writeFileSync(target, 'x');
            symlinkSync(target, join(dir, 'link.txt'));
            const r = checkRealpath(dir, join(dir, 'link.txt'));
            expect(r).not.toBeNull();
            expect(r!.ok).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    it('несуществующий файл внутри корня → ok (для записи)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fd-path-'));
        try {
            const r = checkRealpath(dir, join(dir, 'nope.md'));
            expect(r.ok).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('симлинк-каталог в середине пути → ошибка скоупа', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fd-path-'));
        const outside = mkdtempSync(join(tmpdir(), 'fd-out-'));
        try {
            symlinkSync(outside, join(dir, 'sub'));
            const r = checkRealpath(dir, join(dir, 'sub', 'new.md'));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error).toContain('symlink');
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    it('висячий симлинк → ошибка скоупа (dangling symlink)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fd-path-'));
        try {
            symlinkSync(join(dir, 'no-such-target'), join(dir, 'dangling'));
            const r = checkRealpath(dir, join(dir, 'dangling'));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error).toContain('dangling symlink');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('обычный файл внутри корня → ok', () => {
        const dir = mkdtempSync(join(tmpdir(), 'fd-path-'));
        try {
            const p = join(dir, 'a.md');
            writeFileSync(p, 'x');
            const r = checkRealpath(dir, p);
            expect(r).not.toBeNull();
            expect(r!.ok).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
