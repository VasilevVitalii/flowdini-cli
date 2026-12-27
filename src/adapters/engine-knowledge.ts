/**
 * Скоуп знаний: правило, связывающее список knowledge-файлов шага (TStepParam) с
 * чтением (v5 §4.1). Файл вне knowledgeFileList шага читать нельзя — рантайм
 * возвращает E_KNOWLEDGE_OUT_OF_SCOPE. Это один из четырёх файлов, импортирующих
 * движок (здесь — только тип TStepParam).
 */
import type { TStepParam } from 'flowdini-engine';

export type TKnowledgeScope = TStepParam['knowledgeFileList'];

/** Скоуп знаний шага как множество (null-безопасно). */
export function knowledgeScopeOf(param: Pick<TStepParam, 'knowledgeFileList'>): Set<string> {
    return new Set(param.knowledgeFileList ?? []);
}

/** Файл в скоупе знаний шага? (список не задан → ничего не в скоупе). */
export function isKnowledgeInScope(scope: Set<string>, rel: string): boolean {
    return scope.has(rel);
}
