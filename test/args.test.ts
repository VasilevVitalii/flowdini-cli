import { describe, it, expect } from 'vitest';
import { parseArgs } from '../src/cli/args.js';

describe('parseArgs', () => {
    it('run с задачей', () => {
        const a = parseArgs(['run', 'my-task']);
        expect('error' in a).toBe(false);
        if (!('error' in a)) {
            expect(a.command).toBe('run');
            expect(a.taskName).toBe('my-task');
            expect(a.verbose).toBe(false);
        }
    });

    it('флаги -v и --json', () => {
        const a = parseArgs(['status', 't', '-v', '--json']);
        if (!('error' in a)) {
            expect(a.command).toBe('status');
            expect(a.verbose).toBe(true);
            expect(a.json).toBe(true);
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

    it('без аргументов → help', () => {
        const a = parseArgs([]);
        if (!('error' in a)) expect(a.command).toBe('help');
    });

    it('лишний аргумент → error', () => {
        const a = parseArgs(['run', 'a', 'b']);
        expect('error' in a).toBe(true);
    });
});
