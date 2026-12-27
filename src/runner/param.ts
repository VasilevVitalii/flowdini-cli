/**
 * Построение входа шага (v5 §3.1): листинг каталога задачи + настройки + скоуп знаний.
 */
import type { TStepParam } from '../adapters/engine-step.js';
import { listFiles } from '../adapters/fs/list.js';
import type { TRunContext } from './context.js';

export async function buildParam(ctx: TRunContext): Promise<TStepParam> {
    const listing = await listFiles(ctx.taskPath, () => true, { symlinks: 'error' });
    if (!listing.ok) throw new Error(listing.error);
    return {
        taskRelativeFileNameList: listing.files,
        setting: ctx.setting.toSetting(),
        knowledgeFileList: ctx.knowledgeScope.size > 0 ? [...ctx.knowledgeScope].sort() : undefined,
        now: ctx.now(),
    };
}
