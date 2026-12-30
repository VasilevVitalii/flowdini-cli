/**
 * Обработчики файловых команд (v5 §4.2–4.4). Все пути резолвятся внутри каталога
 * задачи; запись — атомарная (temp+rename), append — O_APPEND. Знания — только
 * внутри knowledgeScope шага (E_KNOWLEDGE_OUT_OF_SCOPE иначе).
 */
import { existsSync, readFileSync } from 'node:fs';
import { atomicAppend, atomicDelete, atomicWrite } from '../adapters/fs/atomic.js';
import { checkRealpath, resolveInScope } from '../adapters/fs/paths.js';
import { readKnowledgeFile, toText } from '../adapters/knowledge.js';
import type {
    TStepCommandFileAppendArg,
    TStepCommandFileAppendRes,
    TStepCommandFileDeleteArg,
    TStepCommandFileDeleteRes,
    TStepCommandFileReadArg,
    TStepCommandFileReadRes,
    TStepCommandFileWriteArg,
    TStepCommandFileWriteRes,
} from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

function asError(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** realpath-containment для существующего файла (защита от symlink-эскапа). */
function guardSymlink(ctx: TRunContext, absPath: string): string | undefined {
    const rp = checkRealpath(ctx.taskPath, absPath);
    return rp.ok ? undefined : rp.error;
}

export async function fileRead(ctx: TRunContext, arg: TStepCommandFileReadArg): Promise<TStepCommandFileReadRes> {
    if (arg.scope === 'knowledge') {
        if (!ctx.knowledgeScope.has(arg.fullFileName)) {
            return { error: `E_KNOWLEDGE_OUT_OF_SCOPE: ${arg.fullFileName}` };
        }
        try {
            const text = await readKnowledgeFile(ctx.knowledgeRoot, arg.fullFileName);
            if (text === null) return { text: '' };
            return { text };
        } catch (e) {
            return { error: `E_KNOWLEDGE_READ: ${asError(e)}` };
        }
    }
    const r = resolveInScope(ctx.taskPath, arg.fullFileName);
    if (!r.ok) return { error: r.error };
    const sym = guardSymlink(ctx, r.path);
    if (sym !== undefined) return { error: sym };
    try {
        const buf = readFileSync(r.path);
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return { text: toText(arg.fullFileName, bytes) };
    } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return { text: '' };
        return { error: `E_FILE_READ: ${asError(e)}` };
    }
}

export function fileWrite(ctx: TRunContext, arg: TStepCommandFileWriteArg): TStepCommandFileWriteRes {
    const r = resolveInScope(ctx.taskPath, arg.fullFileName);
    if (!r.ok) return { error: r.error };
    const sym = guardSymlink(ctx, r.path);
    if (sym !== undefined) return { error: sym };
    const existed = existsSync(r.path);
    const res = atomicWrite(r.path, arg.content);
    if (res.error === undefined) ctx.taskLog.debug(`${existed ? 'update' : 'create'} ${arg.fullFileName}`);
    return res;
}

export function fileDelete(ctx: TRunContext, arg: TStepCommandFileDeleteArg): TStepCommandFileDeleteRes {
    const r = resolveInScope(ctx.taskPath, arg.fullFileName);
    if (!r.ok) return { error: r.error };
    const sym = guardSymlink(ctx, r.path);
    if (sym !== undefined) return { error: sym };
    const res = atomicDelete(r.path);
    if (res.error === undefined) ctx.taskLog.debug(`delete ${arg.fullFileName}`);
    return res;
}

export function fileAppend(ctx: TRunContext, arg: TStepCommandFileAppendArg): TStepCommandFileAppendRes {
    const r = resolveInScope(ctx.taskPath, arg.fullFileName);
    if (!r.ok) return { error: r.error };
    const sym = guardSymlink(ctx, r.path);
    if (sym !== undefined) return { error: sym };
    // fileAppend обслуживает только chat.md: новое сообщение (заголовок) не должно
    // приклеиваться к последней строке файла, если человек правил его вручную и
    // оставил без завершающей пустой строки.
    const res = atomicAppend(r.path, arg.content, { ensureBlankLineBefore: true });
    if (res.error === undefined) ctx.taskLog.debug(`append ${arg.fullFileName}`);
    return res;
}
