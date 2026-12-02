// Версия flowdini — из package.json. При компиляции в бинарник (build.mjs) esbuild
// подставляет её через define `__FLOWDINI_VERSION__` (package.json не читается из
// snapshot). В обычном node-запуске (npm bin) define нет — читаем package.json рядом.
import { createRequire } from 'node:module';

declare const __FLOWDINI_VERSION__: string | undefined;

const require = createRequire(import.meta.url);

export const VERSION: string =
  typeof __FLOWDINI_VERSION__ === 'string'
    ? __FLOWDINI_VERSION__
    : (require('../package.json') as { version: string }).version;
