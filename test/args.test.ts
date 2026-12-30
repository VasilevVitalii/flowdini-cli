import { describe, it, expect } from 'vitest';
import { parseArgs } from '../src/cli/args.js';

describe('parseArgs', () => {
    it('run с задачей', () => {
        const a = parseArgs(['run', 'my-task']);
        expect('error' in a).toBe(false);
        if (!('error' in a)) {
            expect(a.command).toBe('run');
            expect(a.taskName).toBe('my-task');
        }
    });

    it('команда без задачи требует <task>', () => {
        const a = parseArgs(['run']);
        expect('error' in a).toBe(true);
    });

    it('неизвестная команда → error', () => {
        const a = parseArgs(['frobnicate']);
        expect('error' in a).toBe(true);
    });

    it('status/cost/help больше не команды → error', () => {
        for (const c of ['status', 'cost', 'help']) {
            expect('error' in parseArgs([c])).toBe(true);
        }
    });

    it('флаг -v больше не поддерживается → error', () => {
        expect('error' in parseArgs(['run', 't', '-v'])).toBe(true);
        expect('error' in parseArgs(['--verbose'])).toBe(true);
    });

    it('без аргументов → справка (command undefined)', () => {
        const a = parseArgs([]);
        if (!('error' in a)) expect(a.command).toBe(undefined);
    });

    it('лишний аргумент → error', () => {
        const a = parseArgs(['run', 'a', 'b']);
        expect('error' in a).toBe(true);
    });

    it('--trace с run → trace=true', () => {
        const a = parseArgs(['run', 't', '--trace']);
        if (!('error' in a)) expect(a.trace).toBe(true);
    });

    it('--trace без run → error', () => {
        expect('error' in parseArgs(['doctor', '--trace'])).toBe(true);
        expect('error' in parseArgs(['version', '--trace'])).toBe(true);
    });

    it('--trace без команды → error', () => {
        expect('error' in parseArgs(['--trace'])).toBe(true);
    });
});
