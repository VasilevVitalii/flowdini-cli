/**
 * xlsx → TSV (первый лист), для toText. Работает с bytes (Uint8Array).
 */
import * as XLSX from 'xlsx';

export function xlsxToTsv(bytes: Uint8Array): string {
    const wb = XLSX.read(bytes, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (ws === undefined) return '';
    return XLSX.utils.sheet_to_csv(ws, { FS: '\t', RS: '\n' });
}
