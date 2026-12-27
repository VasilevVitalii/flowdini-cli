import { describe, it, expect } from 'vitest';
import { isKnowledgeInScope, knowledgeScopeOf } from '../src/adapters/engine-knowledge.js';

describe('knowledgeScopeOf', () => {
    it('список → множество', () => {
        const s = knowledgeScopeOf({ knowledgeFileList: ['a.md', 'b.md'] });
        expect(s.size).toBe(2);
        expect(s.has('a.md')).toBe(true);
    });

    it('список не задан → пусто', () => {
        expect(knowledgeScopeOf({ knowledgeFileList: undefined }).size).toBe(0);
    });
});

describe('isKnowledgeInScope', () => {
    it('файл из списка — в скоупе', () => {
        const s = new Set(['a.md']);
        expect(isKnowledgeInScope(s, 'a.md')).toBe(true);
        expect(isKnowledgeInScope(s, 'b.md')).toBe(false);
    });
});
