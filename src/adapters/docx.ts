/**
 * Извлечение видимого текста из .docx (zip-архив; текст — в word/document.xml).
 * Работает с bytes (Uint8Array), а не с путём — единый интерфейс toText.
 */
import { strFromU8, unzipSync } from 'fflate';

export function extractDocxText(bytes: Uint8Array): string {
    const zip = unzipSync(bytes);
    const xml = zip['word/document.xml'];
    if (xml === undefined) return '';
    return documentXmlToText(strFromU8(xml));
}

function documentXmlToText(xml: string): string {
    const paragraphs: string[] = [];
    for (const p of xml.split(/<w:p[\s>]/)) {
        const text = paragraphText(p);
        if (text !== '') paragraphs.push(text);
    }
    return paragraphs.join('\n');
}

function paragraphText(pXml: string): string {
    let out = '';
    const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:br\s*\/>|<w:cr\s*\/>|<w:tab\s*\/>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(pXml)) !== null) {
        if (m[1] !== undefined) out += decodeXml(m[1]);
        else if (m[0].startsWith('<w:br') || m[0].startsWith('<w:cr')) out += '\n';
        else out += '\t';
    }
    return out;
}

function decodeXml(s: string): string {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}
