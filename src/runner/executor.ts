/**
 * Диспетчер команд шага (v5 §4). Принимает команду движка, логирует её (трасса —
 * stderr при verbose) и делегирует обработчику. Единственный вход движка в рантайм.
 */
import { crash } from '../handlers/crash.js';
import { makeDbHandler } from '../handlers/db.js';
import { fileAppend, fileDelete, fileRead, fileWrite } from '../handlers/file.js';
import { knowledgeGrep } from '../handlers/knowledge.js';
import { llmCall } from '../handlers/llm.js';
import type { TStepCommand, TStepCommandArg } from '../ports/engine-contract.js';
import type { TRunContext } from './context.js';

function describe(arg: TStepCommandArg): string {
    switch (arg.kind) {
        case 'fileRead':
            return arg.scope === 'knowledge' ? `knowledge:${arg.fullFileName}` : arg.fullFileName;
        case 'fileWrite':
        case 'fileDelete':
        case 'fileAppend':
            return arg.fullFileName;
        case 'llm':
            return arg.role;
        case 'knowledgeGrep':
            return arg.pattern;
        case 'dbCall':
            return `${arg.tool} ${JSON.stringify(arg.args)}`;
        case 'dbSnapshot':
            return `${arg.objects.length} objects`;
        case 'crash':
            return arg.reason;
    }
}

export interface TExecutor {
    command: TStepCommand;
    close(): Promise<void>;
}

export function makeExecutor(ctx: TRunContext): TExecutor {
    const db = makeDbHandler(ctx);

    const command = (async (arg: TStepCommandArg) => {
        ctx.log(arg.kind, describe(arg));
        switch (arg.kind) {
            case 'fileRead':
                return fileRead(ctx, arg);
            case 'fileWrite':
                return fileWrite(ctx, arg);
            case 'fileDelete':
                return fileDelete(ctx, arg);
            case 'fileAppend':
                return fileAppend(ctx, arg);
            case 'llm':
                return llmCall(ctx, arg);
            case 'knowledgeGrep':
                return knowledgeGrep(ctx, arg);
            case 'dbCall':
                return db.dbCall(arg);
            case 'dbSnapshot':
                return db.dbSnapshot(arg);
            case 'crash':
                return crash(ctx, arg);
        }
    }) as TStepCommand;

    return { command, close: () => db.close() };
}
