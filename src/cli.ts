#!/usr/bin/env node
// CLI автономного рантайма flowdini: `flowdini run <taskDir> [flags]`.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readSpec, validateSpec } from 'flowdini-engine';
import { loadProviderConfig, loadModelConfig, loadRoleConfig, loadDbConfig, loadManifest, findManifest, validateModelConfig, validateDbConfig } from './config.js';
import { openDb } from './db.js';
import type { TFdDbClient } from './db.js';
import { run } from './driver.js';
import { VERSION } from './version.js';

function usage(): string {
  return `flowdini — database-first software development: AI roles write a markdown
task journal and build database objects via a built-in DB source.

Usage:
  flowdini run <taskDir|task name> [flags]

Config paths are taken from the flowdini.yaml manifest (searched upward from
cwd/taskDir; relative paths are relative to the manifest directory). A CLI flag
overrides the manifest; without a manifest, ./fd.*.yaml next to the binary are used.
<taskDir> is a path to a task; if no such path exists and the manifest sets
task-dir (task root), the value is treated as a task name inside it.

Flags:
  --spec-conf <path>      SPEC file (fd.spec.yaml); manifest wins, else ./fd.spec.yaml next to the binary
  --provider-conf <path>  LLM vendors (fd.provider.yaml); manifest wins, else ./fd.provider.yaml next to the binary
  --model-conf <path>     model catalog (fd.model.yaml); manifest wins, else ./fd.model.yaml next to the binary
  --role-conf <path>      roles -> models + DB permissions (fd.role.yaml); manifest wins, else ./fd.role.yaml next to the binary
  --db-conf <path>        built-in DB catalog (fd.db.yaml); manifest wins, else ./fd.db.yaml next to the binary
  --knowledge-dir <path>  knowledge root for context/fd-knowledge; manifest wins, else ./knowledge next to the binary
  --max-steps <n>         step limit per run; default 1 (one step per run)
  --dry-run               do not write to the journal (print the section to stdout)
`;
}

const VALUE_FLAGS = new Set([
  '--spec-conf', '--provider-conf', '--model-conf', '--role-conf', '--db-conf', '--knowledge-dir', '--max-steps',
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
  if (argv.length === 0) {
    process.stdout.write(`flowdini v${VERSION}\n\n${usage()}`);
    process.exit(0);
  }
  if (argv.length < 2 || argv[0] !== 'run') {
    process.stderr.write(usage());
    process.exit(2);
  }
  let taskArg = argv[1];
  const f = flags(argv.slice(2));

  // Манифест flowdini.yaml — «рут» проекта: ищем от cwd вверх, затем от taskDir
  // вверх (задача может лежать в подкаталоге проекта). Пути конфигов в манифесте
  // — относительные к каталогу манифеста; флаг CLI перебивает манифест.
  const manifestPath = findManifest(process.cwd()) ?? findManifest(resolve(taskArg));
  const manifest = manifestPath !== null ? loadManifest(manifestPath) : undefined;
  const manifestBase = manifestPath !== null ? dirname(manifestPath) : process.cwd();
  // Fallback без манифеста — каталог самого бинарника (или скрипта при node-запуске),
  // а не cwd: конфиги лежат рядом с исполняемым файлом.
  const binDir = dirname(resolve(process.argv[1]));

  // Задача: полный путь (абсолютный или от cwd) работает как раньше; иначе `<taskDir>`
  // — имя задачи, резолвится внутри корня задач из манифеста (`task-dir`).
  if (manifest?.taskDir !== undefined) {
    const direct = resolve(taskArg);
    if (!existsSync(direct)) taskArg = resolve(manifestBase, manifest.taskDir, taskArg);
  }

  const specPath = f['--spec-conf'] ?? (manifest ? resolve(manifestBase, manifest.specConf) : resolve(binDir, 'fd.spec.yaml'));
  const providerPath = f['--provider-conf'] ?? (manifest ? resolve(manifestBase, manifest.providerConf) : resolve(binDir, 'fd.provider.yaml'));
  const modelPath = f['--model-conf'] ?? (manifest ? resolve(manifestBase, manifest.modelConf) : resolve(binDir, 'fd.model.yaml'));
  const rolePath = f['--role-conf'] ?? (manifest ? resolve(manifestBase, manifest.roleConf) : resolve(binDir, 'fd.role.yaml'));
  const dbPath = f['--db-conf'] ?? (manifest ? resolve(manifestBase, manifest.dbConf) : resolve(binDir, 'fd.db.yaml'));
  const knowledgeRoot = f['--knowledge-dir'] ?? (manifest?.knowledgeDir !== undefined ? resolve(manifestBase, manifest.knowledgeDir) : resolve(binDir, 'knowledge'));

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
  const dbCfg = loadDbConfig(dbPath);
  const dbErrors = validateDbConfig(role);
  if (dbErrors.length > 0) {
    process.stderr.write('DB config errors (fd.db.yaml / fd.role.yaml):\n');
    for (const e of dbErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }

  // Проверка флагов до открытия БД: не тратим ресурсы при невалидном --max-steps.
  let maxSteps = 1;
  if (f['--max-steps'] !== undefined) {
    const n = Number(f['--max-steps']);
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write(`--max-steps: expected an integer >= 1, got "${f['--max-steps']}"\n`);
      process.exit(2);
    }
    maxSteps = n;
  }

  // Источник БД из fd.db.yaml: ключ обязан быть `connection` (fail-closed).
  // Настройки коннекта — прямо в fd.db.yaml (kind/host/port/login/password/base/service);
  // маппинг в TConnectionParam делает config.ts. `connection` (в opts, для obj-path)
  // = имя БД (base/service) — НЕ путать с ключом `db.connection` в yaml.
  let db: TFdDbClient | undefined;
  let connection: string | undefined;
  for (const [alias, server] of Object.entries(dbCfg.db)) {
    if (alias !== 'connection') {
      process.stderr.write(`unknown built-in DB source "${alias}" (known: connection)\n`);
      process.exit(1);
    }
    db = await openDb(server.param);
    connection = server.name;
  }

  const dryRun = f['--dry-run'] === 'true';
  try {
    const res = await run({
      taskDir: taskArg,
      spec,
      provider,
      model,
      role,
      db,
      knowledgeRoot,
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
    if (db !== undefined) await db.close();
  }
}

main().catch((e) => {
  process.stderr.write(`flowdini: ${(e as Error).message}\n`);
  process.exit(1);
});
