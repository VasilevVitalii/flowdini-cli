/**
 * Сценарий `status` (v5 §8): позиция задачи в каноне. Этап определяется по наличию
 * канонических файлов; последние строки chat.md — хвост журнала. (MVP: без полного
 * разбора гейтов — движок не экспортирует positionOf; при необходимости расширить.)
 */
import { readFileSync, statSync } from 'node:fs';
import { checkRealpath, resolveInScope } from '../adapters/fs/paths.js';
import type { TCliOutput } from '../cli/output.js';
import { bootstrap } from '../runner/bootstrap.js';

const NOOP = { verbose: false, log: () => undefined };

function tail(text: string, n: number): string[] {
    const lines = text.split('\n');
    return lines.slice(-n);
}

/** Этап по артефактам — домысел: движок не экспортирует positionOf (Q1), не угадываем. */
function stageOf(_files: Set<string>): string {
    return 'unknown';
}

export async function status(cwd: string, taskName: string, output: TCliOutput, json: boolean): Promise<number> {
    const b = await bootstrap(cwd, taskName, NOOP);
    if (!b.ok) {
        output.error(b.error);
        return 1;
    }
    const listing = await import('../adapters/fs/list.js').then((m) => m.listFiles(b.ctx.taskPath));
    if (!listing.ok) {
        output.error(listing.error);
        return 1;
    }
    const list = listing.files;
    const fileSet = new Set(list);

    let chatTail: string[] = [];
    const cr = resolveInScope(b.ctx.taskPath, 'chat.md');
    if (cr.ok) {
        const rp = checkRealpath(b.ctx.taskPath, cr.path);
        if (rp.ok) {
            try {
                const st = statSync(cr.path);
                if (st.isFile()) chatTail = tail(readFileSync(cr.path, 'utf8'), 8);
            } catch {
                /* chat.md ещё нет или висячий симлинк */
            }
        }
    }

    const red = b.ctx.redact;
    if (json) {
        // Редактируем строковые ЗНАЧЕНИЯ до stringify (иначе секрет в значении ломает JSON).
        output.stdout(
            JSON.stringify({
                task: red(taskName),
                stage: stageOf(fileSet),
                files: list.map(red),
                chatTail: chatTail.map(red),
            }),
        );
    } else {
        output.stdout(red(`task:    ${taskName}`));
        output.stdout(red(`stage:   ${stageOf(fileSet)}`));
        output.stdout(red(`files:   ${list.length}`));
        if (chatTail.length > 0) {
            output.stdout(red('chat.md (хвост):'));
            for (const l of chatTail) output.stdout(red(`  ${l}`));
        }
    }
    return 0;
}
