// Типы для vv-db-mcp (пакет публикуется без .d.ts). Минимальный контракт, нужный
// flowdini для self-spawn: подпроцесс --mcp-serve вызывает serve() из vv-db-mcp.
declare module 'vv-db-mcp' {
  export function serve(argv: string[]): Promise<void>;
}
