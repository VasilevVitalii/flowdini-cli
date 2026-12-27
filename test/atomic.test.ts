import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicAppend, atomicDelete, atomicWrite } from '../src/adapters/fs/atomic.js';

function tmp(): string {
    return mkdtempSync(join(tmpdir(), 'fd-atomic-'));
}

describe('atomicWrite', () => {
    it('создаёт файл (и родительские каталоги)', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'sub', 'f.md');
            expect(atomicWrite(p, 'hello')).toEqual({});
            expect(readFileSync(p, 'utf8')).toBe('hello');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('перезаписывает целиком', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'f.md');
            atomicWrite(p, 'a');
            atomicWrite(p, 'b');
            expect(readFileSync(p, 'utf8')).toBe('b');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('пишет большой буфер целиком (writeFileSync с циклом дозаписи)', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'f.md');
            const big = 'x'.repeat(1 << 20); // 1 МБ — частичный writeSync оборвал бы запись
            atomicWrite(p, big);
            expect(readFileSync(p, 'utf8')).toBe(big);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('atomicAppend', () => {
    it('дописывает в конец', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'log.md');
            atomicAppend(p, 'line1\n');
            atomicAppend(p, 'line2\n');
            expect(readFileSync(p, 'utf8')).toBe('line1\nline2\n');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('ошибка чтения (не ENOENT) → error, файл не тронут', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'blocked');
            mkdirSync(p); // каталог: readFileSync даст EISDIR, а не ENOENT
            const r = atomicAppend(p, 'x');
            expect(r.error).toBeDefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('atomicDelete', () => {
    it('удаляет; отсутствующий файл — успех (идемпотентность)', () => {
        const dir = tmp();
        try {
            const p = join(dir, 'f.md');
            atomicWrite(p, 'x');
            expect(atomicDelete(p)).toEqual({});
            expect(existsSync(p)).toBe(false);
            expect(atomicDelete(p)).toEqual({}); // повтор не бросает
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
