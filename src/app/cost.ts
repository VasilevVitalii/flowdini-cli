/**
 * Сценарий `cost` (v5 §8): сводка расхода по задаче из `<root>/.flowdini/price.csv`.
 */
import { readFileSync } from 'node:fs';
import type { TCliOutput } from '../cli/output.js';
import { priceFilePath } from '../adapters/price.js';
import { findManifest } from '../adapters/config.js';
import { dirname } from 'node:path';

interface TAcc {
    calls: number;
    cost: number;
    currency: string;
}

export function cost(cwd: string, taskName: string, output: TCliOutput, json: boolean): number {
    const manifestPath = findManifest(cwd);
    if (manifestPath === null) {
        output.error('E_MANIFEST_NOT_FOUND: flowdini.yaml');
        return 1;
    }
    const file = priceFilePath(dirname(manifestPath));
    let text: string;
    try {
        text = readFileSync(file, 'utf8');
    } catch {
        if (json) output.stdout(JSON.stringify({ task: taskName, rows: [], total: [] }));
        else output.stdout('расходов нет');
        return 0;
    }

    const byRole = new Map<string, Map<string, TAcc>>();
    for (const line of text.split('\n')) {
        if (line.trim() === '') continue;
        const parts = line.split(';');
        if (parts.length < 9) continue;
        const task = parts[1];
        const role = parts[2];
        const costStr = parts[6];
        const currency = parts[7] === '' ? '—' : parts[7];
        const outcome = parts[8];
        if (task !== taskName) continue;
        const costN = Number.parseFloat(costStr) || 0;
        const calls = outcome === 'error' ? 0 : 1; // успешные вызовы считаются по success
        let byCur = byRole.get(role);
        if (byCur === undefined) {
            byCur = new Map();
            byRole.set(role, byCur);
        }
        const acc = byCur.get(currency) ?? { calls: 0, cost: 0, currency };
        acc.calls += calls;
        acc.cost += costN;
        byCur.set(currency, acc);
    }

    if (json) {
        const rows = [...byRole.entries()].map(([role, byCur]) => ({
            role,
            byCurrency: [...byCur.entries()].map(([currency, a]) => ({ currency, calls: a.calls, cost: a.cost })),
        }));
        output.stdout(JSON.stringify({ task: taskName, rows }));
        return 0;
    }

    if (byRole.size === 0) {
        output.stdout('расходов по задаче нет');
        return 0;
    }
    output.stdout(`${'role'.padEnd(20)} ${'calls'.padStart(6)} ${'cost'.padStart(14)}`);
    for (const [role, byCur] of byRole) {
        for (const [currency, a] of byCur) {
            output.stdout(`${role.padEnd(20)} ${String(a.calls).padStart(6)} ${`${a.cost.toFixed(4)} ${currency}`.padStart(14)}`);
        }
    }
    return 0;
}
