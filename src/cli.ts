#!/usr/bin/env node
// CLI автономного рантайма flowdini: `flowdini run <taskDir> [flags]`.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readSpec, validateSpec } from 'flowdini-engine';
import { loadProviderConfig, loadModelConfig, loadRoleConfig, loadMcpConfig, loadManifest, findManifest, validateModelConfig, validateMcpConfig } from './config.js';
import { BUILTIN_MCP } from './mcp.js';
import type { TFdMcpClient } from './mcp.js';
import { run } from './driver.js';
import { VERSION } from './version.js';

function usage(): string {
  return `flowdini — autonomous runner for fd-tasks: AI roles take turns writing a
markdown task journal and work on database objects through a built-in MCP server.

Usage:
  flowdini run <taskDir|task name> [flags]

Config paths are taken from the flowdini.yaml manifest (searched upward from
cwd/taskDir; relative paths are relative to the manifest directory). A CLI flag
overrides the manifest; without a manifest, ./fd.*.yaml defaults are used.
<taskDir> is a path to a task; if no such path exists and the manifest sets
task (task root), the value is treated as a task name inside it.

Flags:
  --spec <path>        SPEC file (fd.spec.yaml); default from manifest, else ./fd.spec.yaml
  --provider <path>    LLM vendors (fd.provider.yaml); default from manifest, else ./fd.provider.yaml
  --model <path>       model catalog (fd.model.yaml); default from manifest, else ./fd.model.yaml
  --role <path>        roles -> models + MCP permissions (fd.role.yaml); default from manifest, else ./fd.role.yaml
  --mcp <path>         built-in MCP server catalog (fd.mcp.yaml); default from manifest, else ./fd.mcp.yaml
  --vault-root <path>  vault root for context/fd-vault; default from manifest, else taskDir
  --max-steps <n>      step limit per run; default 20
  --dry-run            do not write to the journal (print the section to stdout)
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
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    if (BOOL_FLAGS.has(a)) {
      out[a] = 'true';
      continue;
    }
    if (!VALUE_FLAGS.has(a)) throw new Error(`unknown flag: ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`flag ${a} requires a value`);
    out[a] = next;
    i++;
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === '--mcp-serve') {
    const { serve } = await import('vv-db-mcp');
    await serve(argv.slice(1));
    return;
  }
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
    process.stderr.write('SPEC config errors:\n');
    for (const e of specErrors) process.stderr.write(`  - ${e.path}: ${e.error}\n`);
    process.exit(1);
  }
  const provider = loadProviderConfig(providerPath);
  const model = loadModelConfig(modelPath);
  const modelErrors = validateModelConfig(model, provider);
  if (modelErrors.length > 0) {
    process.stderr.write('model config errors (fd.model.yaml):\n');
    for (const e of modelErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }
  const role = loadRoleConfig(rolePath);
  const mcpCfg = loadMcpConfig(mcpPath);
  const mcpErrors = validateMcpConfig(mcpCfg, role);
  if (mcpErrors.length > 0) {
    process.stderr.write('MCP config errors (fd.mcp.yaml / fd.role.yaml):\n');
    for (const e of mcpErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }

  // Проверка флагов до подъёма MCP: не плодим дочерний процесс при невалидном --max-steps.
  let maxSteps = 20;
  if (f['--max-steps'] !== undefined) {
    const n = Number(f['--max-steps']);
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write(`--max-steps: expected an integer >= 1, got "${f['--max-steps']}"\n`);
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
      process.stderr.write(`unknown built-in MCP server "${alias}" (known: ${Object.keys(BUILTIN_MCP).join(', ')})\n`);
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
        console.log('=== dry-run: section the agent would write ===');
        for (const s of res.drySections) console.log(s);
        console.log('=== end of dry-run (journal and DB unchanged) ===');
      }
      // Сбой/предупреждения в dry-run тоже видны: иначе авария молча падает в «открытых дуг нет».
      if (res.dryWarnings.length > 0) {
        console.log('=== dry-run: warnings ===');
        for (const w of res.dryWarnings) console.log(`  ⚠ ${w}`);
      }
      if (res.errors.length > 0) {
        console.log('errors:');
        for (const e of res.errors) console.log(`  - ${e}`);
        process.exitCode = 1;
      }
      return;
    }
    if (res.steps > 0) {
      console.log(`steps completed: ${res.steps}`);
    }
    if (res.warnings.length > 0) {
      console.log('warnings:');
      for (const w of res.warnings) console.log(`  ⚠ ${w}`);
    }
    if (res.errors.length > 0) {
      console.log('errors:');
      for (const e of res.errors) console.log(`  - ${e}`);
      process.exitCode = 1;
    } else if (res.stoppedFor !== null) {
      console.log(`stopping: waiting for "${res.stoppedFor}"`);
    } else if (res.hitMaxSteps) {
      console.log(`step limit reached (${res.steps}) — open arcs remain; run again`);
    } else {
      console.log('no open AI arcs (DONE or blocked)');
    }
  } finally {
    if (mcp !== undefined) await mcp.close();
  }
}

main().catch((e) => {
  process.stderr.write(`flowdini: ${(e as Error).message}\n`);
  process.exit(1);
});
