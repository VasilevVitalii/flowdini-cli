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
overrides the manifest; without a manifest, ./fd.*.yaml defaults are used.
<taskDir> is a path to a task; if no such path exists and the manifest sets
task-dir (task root), the value is treated as a task name inside it.

Flags:
  --spec-conf <path>      SPEC file (fd.spec.yaml); default from manifest, else ./fd.spec.yaml
  --provider-conf <path>  LLM vendors (fd.provider.yaml); default from manifest, else ./fd.provider.yaml
  --model-conf <path>     model catalog (fd.model.yaml); default from manifest, else ./fd.model.yaml
  --role-conf <path>      roles -> models + DB permissions (fd.role.yaml); default from manifest, else ./fd.role.yaml
  --db-conf <path>        built-in DB catalog (fd.db.yaml); default from manifest, else ./fd.db.yaml
  --knowledge-dir <path>  knowledge root for context/fd-knowledge; default from manifest, else taskDir
  --max-steps <n>         step limit per run; default 20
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

  // Задача: полный путь (абсолютный или от cwd) работает как раньше; иначе `<taskDir>`
  // — имя задачи, резолвится внутри корня задач из манифеста (`task-dir`).
  if (manifest?.taskDir !== undefined) {
    const direct = resolve(taskArg);
    if (!existsSync(direct)) taskArg = resolve(manifestBase, manifest.taskDir, taskArg);
  }

  const specPath = f['--spec-conf'] ?? (manifest ? resolve(manifestBase, manifest.specConf) : 'fd.spec.yaml');
  const providerPath = f['--provider-conf'] ?? (manifest ? resolve(manifestBase, manifest.providerConf) : 'fd.provider.yaml');
  const modelPath = f['--model-conf'] ?? (manifest ? resolve(manifestBase, manifest.modelConf) : 'fd.model.yaml');
  const rolePath = f['--role-conf'] ?? (manifest ? resolve(manifestBase, manifest.roleConf) : 'fd.role.yaml');
  const dbPath = f['--db-conf'] ?? (manifest ? resolve(manifestBase, manifest.dbConf) : 'fd.db.yaml');
  const knowledgeRoot = f['--knowledge-dir'] ?? (manifest?.knowledgeDir !== undefined ? resolve(manifestBase, manifest.knowledgeDir) : undefined);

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
  const dbErrors = validateDbConfig(dbCfg, role);
  if (dbErrors.length > 0) {
    process.stderr.write('DB config errors (fd.db.yaml / fd.role.yaml):\n');
    for (const e of dbErrors) process.stderr.write(`  - ${e.name}: ${e.error}\n`);
    process.exit(1);
  }

  // Проверка флагов до открытия БД: не тратим ресурсы при невалидном --max-steps.
  let maxSteps = 20;
  if (f['--max-steps'] !== undefined) {
    const n = Number(f['--max-steps']);
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write(`--max-steps: expected an integer >= 1, got "${f['--max-steps']}"\n`);
      process.exit(2);
    }
    maxSteps = n;
  }

  // Источники БД из каталога fd.db.yaml: алиас обязан быть встроенным (fail-closed).
  // `config-dir` — путь к конфигу (.connect.json): абсолютный или относительный к
  // каталогу fd.db.yaml; `connection` — имя соединения внутри этого конфига.
  // Сейчас встроенный источник один (`database`) — один клиент.
  let db: TFdDbClient | undefined;
  let connection: string | undefined;
  const dbDir = dirname(resolve(dbPath));
  for (const [alias, server] of Object.entries(dbCfg.db)) {
    if (alias !== 'database') {
      process.stderr.write(`unknown built-in DB source "${alias}" (known: database)\n`);
      process.exit(1);
    }
    if (server.configDir === undefined) continue; // объявлен в каталоге, но не подключён
    db = await openDb(resolve(dbDir, server.configDir), server.connection);
    connection = server.connection;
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
