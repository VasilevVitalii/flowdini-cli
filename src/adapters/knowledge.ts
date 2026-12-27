/**
 * Чтение и grep по knowledge (v5 §4.6). toText конвертирует любой конвертируемый
 * формат в текст (md/yaml/yml/json/sql/txt — как есть, docx → текст, xlsx → TSV).
 * Пути резолвятся внутри корня (реального — realpath) через fs/paths. Только чтение.
 */
import { readFile, realpath } from 'node:fs/promises';
import { isTextFile, listFiles } from './fs/list.js';
import { checkRealpath, resolveInScope } from './fs/paths.js';
import { extractDocxText } from './docx.js';
import { xlsxToTsv } from './xlsx.js';

export interface TFdKnowledgeHit {
    file: string;
    line: number;
    text: string;
}

export interface TFdKnowledgeSearch {
    hits: TFdKnowledgeHit[];
    error?: string;
}

/** Конвертация bytes → текст по расширению файла (v5 §4.1). */
export function toText(fileName: string, bytes: Uint8Array): string {
    const i = fileName.lastIndexOf('.');
    const ext = i < 0 ? '' : fileName.slice(i).toLowerCase();
    switch (ext) {
        case '.docx':
            return extractDocxText(bytes);
        case '.xlsx':
            return xlsxToTsv(bytes);
        default:
            return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
}

/** Относительные имена всех конвертируемых файлов knowledge. Пусто, если корня нет; заданный, но недоступный корень — ошибка. */
export async function knowledgeFileList(root: string | null): Promise<string[]> {
    if (root === null) return [];
    let rr: string;
    try {
        rr = await realpath(root);
    } catch {
        throw new Error(`корень знаний недоступен: ${root}`);
    }
    const l = await listFiles(rr, isTextFile);
    if (!l.ok) throw new Error(l.error);
    return l.files;
}

/** Прочитать файл knowledge внутри корня → текст; null — вне корня/не читается. */
export async function readKnowledgeFile(root: string | null, rel: string): Promise<string | null> {
    if (root === null) return null;
    const rr = await realpath(root).catch(() => null);
    if (rr === null) return null;
    const r = resolveInScope(rr, rel);
    if (!r.ok) return null;
    const c = checkRealpath(rr, r.path);
    if (!c.ok) return null;
    try {
        const buf = await readFile(r.path);
        return toText(rel, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (e) {
        // ENOENT — файла нет (Q10: пустая строка); остальное (EACCES, EIO, битый docx/xlsx) — ошибка.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
    }
}

/** Grep по knowledge: подстрока (регистронезависимо), лимит совпадений. Нечитаемые файлы — в error. */
export async function searchKnowledge(root: string | null, pattern: string, limit = 50): Promise<TFdKnowledgeSearch> {
    if (pattern.trim() === '' || root === null) return { hits: [] };
    const needle = pattern.toLowerCase();
    const hits: TFdKnowledgeHit[] = [];
    const unread: string[] = [];
    for (const rel of await knowledgeFileList(root)) {
        let text: string | null;
        try {
            text = await readKnowledgeFile(root, rel);
        } catch {
            unread.push(rel);
            continue;
        }
        if (text === null) continue;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(needle)) {
                hits.push({ file: rel, line: i + 1, text: lines[i].trim() });
                if (hits.length >= limit) break;
            }
        }
        if (hits.length >= limit) break;
    }
    const error = unread.length > 0
        ? `E_KNOWLEDGE_READ: не прочитано файлов: ${unread.length} (${unread.slice(0, 10).join(', ')}${unread.length > 10 ? '…' : ''})`
        : undefined;
    return { hits, error };
}
