#!/usr/bin/env node
// CLI автономного рантайма flowdini: `flowdini run <taskDir> [flags]`.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readSpec, validateSpec } from 'flowdini-engine';
import { loadProviderConfig, loadModelConfig, loadRoleConfig, loadMcpConfig, loadManifest, findManifest, validateModelConfig, validateMcpConfig } from './config.js';
import { BUILTIN_MCP } from './mcp.js';
import type { TFdMcpClient } from './mcp.js';
import { run } from './driver.js';

// Версия пакета — из package.json (не дублируем литерал, чтобы не рассинхронизироваться при bump).
const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version as string;

function usage(): string {
  return `flowdini — автономный рантайм (без Hermes/Codex)

Использование:
  flowdini run <taskDir|имя задачи> [flags]

Пути к конфигам берутся из манифеста flowdini.yaml (ищется от cwd/taskDir
вверх по дереву; относительные пути — от каталога манифеста). Флаг CLI
перебивает манифест; без манифеста — дефолты ./fd.*.yaml. <taskDir> — путь
к задаче; если такого пути нет и в манифесте задан task (корень задач),
значение трактуется как имя задачи внутри него.

Flags:
  --spec <path>          SPEC-файл (fd.spec.yaml); по умолчанию из манифеста, иначе ./fd.spec.yaml
  --provider <path>      вендоры LLM (fd.provider.yaml); по умолчанию из манифеста, иначе ./fd.provider.yaml
  --model <path>         каталог моделей (fd.model.yaml); по умолчанию из манифеста, иначе ./fd.model.yaml
  --role <path>          роли → модели + права MCP (fd.role.yaml); по умолчанию из манифеста, иначе ./fd.role.yaml
  --mcp <path>           каталог встроенных MCP-серверов (fd.mcp.yaml); по умолчанию из манифеста, иначе ./fd.mcp.yaml
  --vault-root <path>    корень vault для context/fd-vault; по умолчанию из манифеста, иначе taskDir
  --max-steps <n>        лимит шагов за запуск; по умолчанию 20
  --dry-run              не писать в журнал (печатать раздел в stdout)
`;
}

const VALUE_FLAGS = new Set([
  '--spec', '--provider', '--model', '--role', '--mcp', '--vault-root', '--max-steps',
]);
const BOOL_FLAGS = new Set(['--dry-run']);

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`неожиданный аргумент: ${a}`);
    if (BOOL_FLAGS.has(a)) {
      out[a] = 'true';
      continue;
    }
    if (!VALUE_FLAGS.has(a)) throw new Error(`неизвестный флаг: ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`флаг ${a} требует значение`);
    out[a] = next;
    i++;
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    process.stdout.write(`flowdini v${VERSION}\n\n${usage()}`);
    process.exit(0);
  }
  if (argv.length < 2 || argv[0] !== 'run') {
    process.stderr.write(usage());
    process.exit(2);
  }
  let taskDir = argv[1];
  const f = flags(argv.slice(2));

  // Манифест flowdini.yaml — «рут» проекта: ищем от cwd вверх, затем от taskDir
  // вверх (задача может лежать в подкаталоге проекта). Пути конфигов в манифесте
  // — относительные к каталогу манифеста; флаг CLI перебивает манифест.
  const manifestPath = findManifest(process.cwd()) ?? findManifest(resolve(taskDir));
  const manifest = manifestPath !== null ? loadManifest(manifestPath) : undefined;
  const manifestBase = manifestPath !== null ? dirname(manifestPath) : process.cwd();

  // Задача: полный путь (абсолютный или от cwd) работает как раньше; иначе `<taskDir>`
  // — имя задачи, резолвится внутри корня задач из манифеста (`task`).
  if (manifest?.task !== undefined) {
    const direct = resolve(taskDir);
    if (!existsSync(direct)) taskDir = resolve(manifestBase, manifest.task, taskDir);
  }

  const specPath = f['--spec'] ?? (manifest ? resolve(manifestBase, manifest.spec) : 'fd.spec.yaml');
  const providerPath = f['--provider'] ?? (manifest ? resolve(manifestBase, manifest.provider) : 'fd.provider.yaml');
  const modelPath = f['--model'] ?? (manifest ? resolve(manifestBase, manifest.model) : 'fd.model.yaml');
  const rolePath = f['--role'] ?? (manifest ? resolve(manifestBase, manifest.role) : 'fd.role.yaml');
  const mcpPath = f['--mcp'] ?? (manifest ? resolve(manifestBase, manifest.mcp) : 'fd.mcp.yaml');
  const vaultRoot = f['--vault-root'] ?? (manifest?.vaultRoot !== undefined ? resolve(manifestBase, manifest.vaultRoot) : undefined);

  const spec = await readSpec(specPath);
  const specErrors = validateSpec(spec);
  if (specErrors.length > 0) {
    process.stderr.write('ошибки SPEC-конфига:\n');
    for (const e of specErrors) process.stderr.write(`  - ${e.path}: ${e.error}\n`);
    process.exit(1);
  }
  const provider = loadProviderConfig(providerPath);
  const model = loadModelConfig(modelPath);
  const modelErrors = validateModelConfig(model, provider);
  if (modelErrors.length > 0) {
    process.stderr.write('ошибки конфига моделей (fd.model.yaml):\n');
    for (const e of modelErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }
  const role = loadRoleConfig(rolePath);
  const mcpCfg = loadMcpConfig(mcpPath);
  const mcpErrors = validateMcpConfig(mcpCfg, role);
  if (mcpErrors.length > 0) {
    process.stderr.write('ошибки конфига MCP (fd.mcp.yaml / fd.role.yaml):\n');
    for (const e of mcpErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }

  // Проверка флагов до подъёма MCP: не плодим дочерний процесс при невалидном --max-steps.
  let maxSteps = 20;
  if (f['--max-steps'] !== undefined) {
    const n = Number(f['--max-steps']);
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write(`--max-steps: ожидалось целое >= 1, получено «${f['--max-steps']}»\n`);
      process.exit(2);
    }
    maxSteps = n;
  }

  // Встроенные MCP-серверы из каталога fd.mcp.yaml: алиас обязан быть встроенным
  // (fail-closed). `config` — путь к конфигу сервера (.connect.json): абсолютный
  // или относительный к каталогу fd.mcp.yaml; `connection` — имя соединения внутри
  // этого конфига. Сейчас встроенный сервер один — один клиент.
  let mcp: TFdMcpClient | undefined;
  let connection: string | undefined;
  const mcpDir = dirname(resolve(mcpPath));
  for (const [alias, server] of Object.entries(mcpCfg.mcp)) {
    const spawn = BUILTIN_MCP[alias];
    if (spawn === undefined) {
      process.stderr.write(`неизвестный встроенный MCP-сервер «${alias}» (известны: ${Object.keys(BUILTIN_MCP).join(', ')})\n`);
      process.exit(1);
    }
    if (server.config === undefined) continue; // объявлен в каталоге, но не подключён
    mcp = await spawn(resolve(mcpDir, server.config));
    connection = server.connection;
  }

  const dryRun = f['--dry-run'] === 'true';
  try {
    const res = await run({
      taskDir,
      spec,
      provider,
      model,
      role,
      mcp,
      vaultRoot,
      connection,
      maxSteps,
      dryRun,
    });
    if (dryRun) {
      if (res.drySections.length > 0) {
        console.log('=== dry-run: раздел, который агент написал бы ===');
        for (const s of res.drySections) console.log(s);
        console.log('=== конец dry-run (журнал и БД не изменены) ===');
      }
      // Сбой/предупреждения в dry-run тоже видны: иначе авария молча падает в «открытых дуг нет».
      if (res.dryWarnings.length > 0) {
        console.log('=== dry-run: предупреждения ===');
        for (const w of res.dryWarnings) console.log(`  ⚠ ${w}`);
      }
      if (res.errors.length > 0) {
        console.log('ошибки:');
        for (const e of res.errors) console.log(`  - ${e}`);
        process.exitCode = 1;
      }
      return;
    }
    if (res.steps > 0) {
      console.log(`шагов выполнено: ${res.steps}`);
    }
    if (res.warnings.length > 0) {
      console.log('предупреждения:');
      for (const w of res.warnings) console.log(`  ⚠ ${w}`);
    }
    if (res.errors.length > 0) {
      console.log('ошибки:');
      for (const e of res.errors) console.log(`  - ${e}`);
      process.exitCode = 1;
    } else if (res.stoppedFor !== null) {
      console.log(`остановка: ждём «${res.stoppedFor}»`);
    } else if (res.hitMaxSteps) {
      console.log(`достигнут лимит шагов (${res.steps}) — есть открытые дуги; запусти снова`);
    } else {
      console.log('открытых AI-дуг нет (DONE или затор)');
    }
  } finally {
    if (mcp !== undefined) await mcp.close();
  }
}

main().catch((e) => {
  process.stderr.write(`flowdini: ${(e as Error).message}\n`);
  process.exit(1);
});
