#!/usr/bin/env node
/**
 * Бинарная точка входа (esbuild entry). Вызывает runCli с argv процесса.
 */
import { runCli } from './cli/main.js';
import { redactPatterns } from './adapters/redact.js';

const cwd = process.cwd();

runCli(process.argv.slice(2), cwd)
    .then((code) => {
        process.exitCode = code;
    })
    .catch((e: unknown) => {
        process.stderr.write(`crash: ${redactPatterns(e instanceof Error ? e.message : String(e))}\n`);
        process.exitCode = 1;
    });
