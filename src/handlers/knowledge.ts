/**
 * Обработчик knowledgeGrep (v5 §4.6). fileRead(scope=knowledge) обрабатывается в
 * file.ts (там же — проверка knowledgeScope).
 */
import { searchKnowledge } from '../adapters/knowledge.js';
import type { TStepCommandKnowledgeGrepArg, TStepCommandKnowledgeGrepRes } from '../ports/engine-contract.js';
import type { TRunContext } from '../runner/context.js';

export async function knowledgeGrep(ctx: TRunContext, arg: TStepCommandKnowledgeGrepArg): Promise<TStepCommandKnowledgeGrepRes> {
    const s = await searchKnowledge(ctx.knowledgeRoot, arg.pattern);
    return s.error !== undefined ? { matches: s.hits, error: s.error } : { matches: s.hits };
}
