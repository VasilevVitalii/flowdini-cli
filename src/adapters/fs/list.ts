/**
 * Рекурсивный листинг каталога с исключениями (v5 §2.2, §3.1.8). Детерминированный
 * порядок (сортировка по относительному пути). Возвращает файлы, а не каталоги.
 * Исключения не зависят от семантики движка (A2): посторонние файлы не должны
 * попадать во вход шага.
 */
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Каталоги, исключаемые из любого листинга. */
export const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.flowdini', 'dist', 'dist.bin', '.fd-tmp']);

/** Файлы-артефакты CLI, не попадающие в листинг каталога задачи. */
const EXCLUDED_FILES = new Set(['price.csv', 'crash.log']);

/** Расширения, конвертируемые в текст (для knowledge: v5 §3.1.8). */
export const TEXT_EXTS = new Set(['.md', '.yaml', '.yml', '.json', '.sql', '.txt', '.docx', '.xlsx']);

/** Конвертируемый ли формат (для листинга знаний). */
export function isTextFile(name: string): boolean {
    const i = name.lastIndexOf('.');
    if (i < 0) return false;
    return TEXT_EXTS.has(name.slice(i).toLowerCase());
}

/**
 * Рекурсивный листинг файлов `root` (относительные имена с `/`, сортированные).
 * `filter` — предикат на имя файла; по умолчанию — все файлы, кроме артефактов CLI.
 */
export async function listFiles(
    root: string,
    filter: (name: string) => boolean = () => true,
): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, isRoot: boolean): Promise<void> => {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch (e) {
            if (isRoot) throw e; // корень недоступен — фатально (иначе молча «пустая задача»)
            return;
        }
        for (const e of entries) {
            if (e.isDirectory()) {
                if (!EXCLUDED_DIRS.has(e.name)) await walk(join(dir, e.name), false);
                continue;
            }
            if (!e.isFile()) continue;
            if (EXCLUDED_FILES.has(e.name)) continue;
            if (e.name.startsWith('.fd-tmp-')) continue;
            if (!filter(e.name)) continue;
            out.push(relative(root, join(dir, e.name)).split(sep).join('/'));
        }
    };
    await walk(root, true);
    out.sort();
    return out;
}
