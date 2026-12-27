/**
 * Сборка контекста прогона (v5 §2.2): манифест вверх от cwd → шесть конфигов →
 * пути задачи/знаний → скоуп знаний. Ошибки — коды без содержимого конфигов.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findManifest, knowledgeRoot, loadSetting, tasksRoot } from '../adapters/config.js';
import { checkRealpath, isSafeRelative } from '../adapters/fs/paths.js';
import { knowledgeFileList } from '../adapters/knowledge.js';
import type { TRunContext } from './context.js';

export type TBootstrapResult = { ok: true; ctx: TRunContext } | { ok: false; error: string };

export async function bootstrap(
    cwd: string,
    taskName: string,
    opts: { verbose: boolean; log(kind: string, detail: string): void },
): Promise<TBootstrapResult> {
    if (!isSafeRelative(taskName) || taskName.includes(';') || /[\r\n\t]/.test(taskName)) {
        return { ok: false, error: `E_TASK_NAME_INVALID: ${JSON.stringify(taskName)}` };
    }
    const manifestPath = findManifest(cwd);
    if (manifestPath === null) {
        return { ok: false, error: `E_MANIFEST_NOT_FOUND: flowdini.yaml (поиск вверх от ${cwd})` };
    }
    const loaded = loadSetting(manifestPath);
    if (!loaded.ok) return { ok: false, error: loaded.error };

    const manifestDir = dirname(manifestPath);
    const tRoot = tasksRoot(manifestDir, loaded.setting.root);
    const taskPath = join(tRoot, taskName);
    // Задача (или промежуточный каталог) — симлинк наружу? Отклонить до листинга (иначе
    // движок получит листинг чужого каталога и сможет писать туда).
    const re = checkRealpath(tRoot, taskPath);
    if (!re.ok) return { ok: false, error: re.error };
    if (!existsSync(taskPath)) {
        return { ok: false, error: `E_TASK_NOT_FOUND: ${taskPath}` };
    }

    const kRoot = knowledgeRoot(manifestDir, loaded.setting.root);
    let knowledgeFiles: string[];
    try {
        knowledgeFiles = await knowledgeFileList(kRoot);
    } catch (e) {
        return { ok: false, error: `E_KNOWLEDGE_READ: ${e instanceof Error ? e.message : String(e)}` };
    }

    const ctx: TRunContext = {
        taskName,
        projectRoot: manifestDir,
        taskPath,
        knowledgeRoot: kRoot,
        knowledgeScope: new Set(knowledgeFiles),
        setting: loaded.setting,
        secrets: loaded.secrets,
        verbose: opts.verbose,
        log: (kind, detail) => opts.log(kind, loaded.secrets.redact(detail)),
        redact: (text) => loaded.secrets.redact(text),
        now: () => new Date(),
    };
    return { ok: true, ctx };
}
