import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeTaskLog } from '../src/adapters/tasklog.js';

function tmpTask(): string {
    return mkdtempSync(join(tmpdir(), 'fd-tasklog-'));
}

describe('makeTaskLog', () => {
    it('debug пишет только в log-debug.txt', () => {
        const task = tmpTask();
        const log = makeTaskLog(task, (t) => t, { now: () => new Date(2026, 11, 28, 22, 0, 0) });
        log.debug('start t');
        const debug = readFileSync(join(task, 'log-debug.txt'), 'utf8');
        expect(debug).toBe('[2026-12-28T22:00:00][DEBUG][0]start t\n');
        expect(existsSync(join(task, 'log-crash.txt'))).toBe(false);
        expect(existsSync(join(task, 'log-trace.txt'))).toBe(false);
        rmSync(task, { recursive: true, force: true });
    });

    it('error пишет в оба файла, [ERROR]', () => {
        const task = tmpTask();
        const log = makeTaskLog(task, (t) => t, { now: () => new Date(2026, 11, 28, 22, 0, 0) });
        log.error('boom');
        expect(readFileSync(join(task, 'log-debug.txt'), 'utf8')).toBe('[2026-12-28T22:00:00][ERROR][0]boom\n');
        expect(readFileSync(join(task, 'log-crash.txt'), 'utf8')).toBe('[2026-12-28T22:00:00][ERROR][0]boom\n');
        rmSync(task, { recursive: true, force: true });
    });

    it('секунды считаются от момента создания логгера', () => {
        const task = tmpTask();
        const seq = [0, 500, 2000]; // создание (0мс), первая запись (+500мс → 0с), вторая (+2000мс → 2с)
        let i = 0;
        const log = makeTaskLog(task, (t) => t, {
            now: () => {
                const ms = seq[Math.min(i, seq.length - 1)];
                i += 1;
                return new Date(2026, 11, 28, 22, 0, 0, ms);
            },
        });
        log.debug('x'); // 0с
        log.debug('y'); // 2с
        const lines = readFileSync(join(task, 'log-debug.txt'), 'utf8').split('\n');
        expect(lines[0]).toContain('][0]x');
        expect(lines[1]).toContain('][2]y');
        rmSync(task, { recursive: true, force: true });
    });

    it('текст редактируется реестром секретов перед записью', () => {
        const task = tmpTask();
        const log = makeTaskLog(task, (t) => t.replace(/pass=\w+/, 'pass=[REDACTED]'), { now: () => new Date(2026, 11, 28, 22, 0, 0) });
        log.error('conn pass=secret123');
        expect(readFileSync(join(task, 'log-debug.txt'), 'utf8')).toContain('pass=[REDACTED]');
        rmSync(task, { recursive: true, force: true });
    });

    it('без trace request/response ничего не пишут', () => {
        const task = tmpTask();
        const log = makeTaskLog(task, (t) => t, { now: () => new Date(2026, 11, 28, 22, 0, 0) });
        log.request('AI.CODER', 'prompt');
        log.response('AI.CODER', 'answer');
        expect(existsSync(join(task, 'log-trace.txt'))).toBe(false);
        expect(existsSync(join(task, 'log-debug.txt'))).toBe(false);
        rmSync(task, { recursive: true, force: true });
    });

    it('trace: debug/error и блоки REQUEST/RECEIVE попадают в log-trace.txt', () => {
        const task = tmpTask();
        const log = makeTaskLog(task, (t) => t, { trace: true, now: () => new Date(2026, 11, 28, 22, 0, 0) });
        log.debug('start');
        log.request('AI.CODER', '{"messages":[]}');
        log.response('AI.CODER', '{"content":"ok"}');
        log.error('boom');
        const trace = readFileSync(join(task, 'log-trace.txt'), 'utf8');
        expect(trace).toContain('[DEBUG][0]start');
        expect(trace).toContain('[REQUEST TO AI.CODER]\n{"messages":[]}');
        expect(trace).toContain('[RECEIVE FROM AI.CODER]\n{"content":"ok"}');
        expect(trace).toContain('[ERROR][0]boom');
        // debug-файл: только события, без блоков трассы
        const debug = readFileSync(join(task, 'log-debug.txt'), 'utf8');
        expect(debug).toContain('start');
        expect(debug).not.toContain('REQUEST TO');
        rmSync(task, { recursive: true, force: true });
    });
});
