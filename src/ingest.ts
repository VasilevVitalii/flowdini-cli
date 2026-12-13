// Host-функции извлечения сырья для роли AI.WRITER (stateless, не MCP):
//   docx/xlsx → текст (чистый JS, бандлится в бинарник),
//   pdf → pdftotext (хост-утилита), встроенные картинки → artifacts/ + OCR (tesseract).
// Никаких записей в БД; картинки пишутся только в <taskDir>/artifacts/.
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unzipSync, strFromU8 } from 'fflate';
import * as XLSX from 'xlsx';

const execFileP = promisify(execFile);

/** Итог сбора сырья для WRITER. */
export interface TIngestResult {
  /** Собранный текст: issue-draft.md + извлечённые docx/xlsx/pdf + OCR картинок. */
  text: string;
  /** Предупреждения (нет pdftotext/tesseract, старый бинарный формат). */
  warnings: string[];
}

const IMAGE_EXT = /\.(png|jpe?g|gif|bmp|tiff?|emf|wmf|svg)$/i;

function decodeXml(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (m, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const cp = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : m;
  });
}

/** Текст из word/document.xml — только текст абзацев (без картинок и схем). */
function docxText(files: Record<string, Uint8Array>): string {
  const doc = files['word/document.xml'];
  if (doc === undefined) return '';
  let s = strFromU8(doc)
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n');
  s = s.replace(/<[^>]+>/g, '');
  return decodeXml(s).replace(/\n{3,}/g, '\n\n').trim();
}

/** Встроенные картинки из zip (docx: word/media/, xlsx: xl/media/). */
function zipImages(files: Record<string, Uint8Array>, prefix: string): Array<{ name: string; data: Uint8Array }> {
  const out: Array<{ name: string; data: Uint8Array }> = [];
  for (const [name, data] of Object.entries(files)) {
    if (name.startsWith(prefix) && IMAGE_EXT.test(name)) out.push({ name: basename(name), data });
  }
  return out;
}

/** xlsx → CSV по всем листам (SheetJS). */
function xlsxText(buf: Uint8Array): string {
  const wb = XLSX.read(buf, { type: 'array' });
  const parts: string[] = [];
  for (const name of wb.SheetNames) {
    parts.push(`=== лист «${name}» ===\n${XLSX.utils.sheet_to_csv(wb.Sheets[name])}`);
  }
  return parts.join('\n\n').trim();
}

async function pdfText(path: string): Promise<string> {
  try {
    const { stdout } = await execFileP('pdftotext', ['-layout', path, '-'], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return '';
  }
}

async function ocrImage(path: string): Promise<string> {
  try {
    const { stdout } = await execFileP('tesseract', [path, 'stdout', '-l', 'eng+rus'], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return '';
  }
}

async function saveImage(artifactsDir: string, img: { name: string; data: Uint8Array }): Promise<string> {
  await mkdir(artifactsDir, { recursive: true });
  const p = join(artifactsDir, img.name);
  await writeFile(p, img.data);
  return p;
}

/** Извлечённые картинки → artifacts/ + OCR; результат добавляется в сырьё. */
async function ingestImages(
  artifactsDir: string,
  imgs: Array<{ name: string; data: Uint8Array }>,
  source: string,
  parts: string[],
): Promise<void> {
  for (const img of imgs) {
    const p = await saveImage(artifactsDir, img);
    const ocr = await ocrImage(p);
    parts.push(
      ocr
        ? `=== ${source} → картинка ${img.name} (OCR) ===\n${ocr}`
        : `=== ${source} → картинка ${img.name} ===\n(извлечена в artifacts/${img.name}; OCR недоступен — tesseract не установлен)`,
    );
  }
}

/**
 * Собрать сырьё задачи для AI.WRITER: issue-draft.md + сопутствующие файлы
 * (docx/xlsx/pdf, встроенные и отдельные картинки). Только чтение исходников;
 * извлечённые картинки пишутся в <taskDir>/artifacts/.
 */
export async function ingestTask(taskDir: string): Promise<TIngestResult> {
  const artifactsDir = join(taskDir, 'artifacts');
  const warnings: string[] = [];
  const parts: string[] = [];

  const draftPath = join(taskDir, 'issue-draft.md');
  if (existsSync(draftPath)) {
    const draft = await readFile(draftPath, 'utf8');
    parts.push(`=== issue-draft.md (сырьё от человека) ===\n${draft.trim()}`);
  }

  const entries = (await readdir(taskDir)).sort();
  for (const name of entries) {
    const ext = extname(name).toLowerCase();
    const full = join(taskDir, name);
    if (!['.docx', '.xlsx', '.pdf', '.doc', '.xls', '.png', '.jpg', '.jpeg', '.gif', '.bmp'].includes(ext)) continue;
    const buf = new Uint8Array(await readFile(full));

    if (ext === '.docx') {
      const files = unzipSync(buf);
      const body = docxText(files);
      parts.push(`=== ${name} (docx) ===\n${body || '(текст не найден)'}`);
      await ingestImages(artifactsDir, zipImages(files, 'word/media/'), name, parts);
    } else if (ext === '.xlsx') {
      const files = unzipSync(buf);
      parts.push(`=== ${name} (xlsx) ===\n${xlsxText(buf)}`);
      await ingestImages(artifactsDir, zipImages(files, 'xl/media/'), name, parts);
    } else if (ext === '.pdf') {
      const text = await pdfText(full);
      if (text) parts.push(`=== ${name} (pdf) ===\n${text}`);
      else warnings.push(`${name}: не удалось извлечь текст pdf (нужен pdftotext в PATH)`);
    } else if (ext === '.doc' || ext === '.xls') {
      warnings.push(`${name}: старый бинарный формат ${ext} — извлечение не поддерживается`);
    } else {
      // Отдельный файл-картинка рядом с сырьём.
      await ingestImages(artifactsDir, [{ name, data: buf }], name, parts);
    }
  }

  return { text: parts.join('\n\n'), warnings };
}
