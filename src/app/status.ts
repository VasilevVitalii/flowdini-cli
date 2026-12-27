/**
 * Сценарий `status` (v5 §8): позиция задачи в каноне. Этап определяется по наличию
 * канонических файлов; последние строки chat.md — хвост журнала. (MVP: без полного
 * разбора гейтов — движок не экспортирует positionOf; при необходимости расширить.)
 */
import { readFileSync } from 'node:fs';
import { checkRealpath, resolveInScope } from '../adapters/fs/paths.js';
import type { TCliOutput } from '../cli/output.js';
import { bootstrap } from '../runner/bootstrap.js';

const NOOP = { verbose: false, log: () => undefined };

function tail(text: string, n: number): string[] {
    const lines = text.split('\n');
    return lines.slice(-n);
}

function stageOf(files: Set<string>): string {
    if (files.has('issue-draft.md') && !files.has('issue-dom.md') && !files.has('issue-app.md')) return 'DRAFT';
    if ((files.has('issue-dom.md') || files.has('issue-app.md')) && !hasObjects(files)) return 'ISSUE';
    if (hasObjects(files)) return 'CODE';
    return 'ISSUE'; // нет черновика — стартуем с вопросов ISSUE
}

function hasObjects(files: Set<string>): boolean {
    for (const f of files) if (f.startsWith('objects/')) return true;
    return false;
}

export async function status(cwd: string, taskName: string, output: TCliOutput, json: boolean): Promise<number> {
    const b = await bootstrap(cwd, taskName, NOOP);
    if (!b.ok) {
        output.error(b.error);
        return 1;
    }
    const list = await import('../adapters/fs/list.js').then((m) => m.listFiles(b.ctx.taskPath));
    const fileSet = new Set(list);

    let chatTail: string[] = [];
    const cr = resolveInScope(b.ctx.taskPath, 'chat.md');
    if (cr.ok) {
        const rp = checkRealpath(b.ctx.taskPath, cr.path);
        if (rp.ok) {
            try {
                chatTail = tail(readFileSync(rp.path, 'utf8'), 8);
            } catch {
                /* chat.md ещё нет */
            }
        }
    }

    const red = b.ctx.redact;
    if (json) {
        output.stdout(
            red(JSON.stringify({
                task: taskName,
                stage: stageOf(fileSet),
                files: list,
                chatTail,
            })),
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
