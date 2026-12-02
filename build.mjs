// Сборка flowdini в бинарник (как bridge: esbuild → CJS → @yao-pkg/pkg).
import * as esbuild from 'esbuild';
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';

const platform = process.argv[2];
if (platform !== 'linux' && platform !== 'win') {
  console.error('Usage: node build.mjs linux|win');
  process.exit(1);
}

const { version } = JSON.parse(readFileSync('package.json', 'utf-8'));
const vvDbMcpVersion = JSON.parse(
  readFileSync('node_modules/vv-db-mcp/package.json', 'utf-8'),
).version;

await esbuild.build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // oracledb — нативный, остаётся внешним: его .node-биндинги подхватывает pkg.
  // node-firebird — чистый JS (wire protocol через net.Socket, без .node), бандлится
  // внутрь. Остальное (включая vv-db-mcp) — внутрь единого бандла.
  external: ['oracledb'],
  define: {
    'import.meta.url': '__importMetaUrl',
    __FLOWDINI_VERSION__: JSON.stringify(version),
    __VV_DB_MCP_VERSION__: JSON.stringify(vvDbMcpVersion),
  },
  banner: {
    js: `const __importMetaUrl = require('url').pathToFileURL(__filename).href;`,
  },
  outfile: 'dist/flowdini.cjs',
});

mkdirSync('dist.bin', { recursive: true });
const target = platform === 'linux' ? 'node22-linux-x64' : 'node22-win-x64';
const output = platform === 'linux' ? 'dist.bin/flowdini' : 'dist.bin/flowdini.exe';

execSync(`npx pkg dist/flowdini.cjs -c package.json --target ${target} --output ${output}`, {
  stdio: 'inherit',
});
