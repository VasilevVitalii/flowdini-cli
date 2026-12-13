// Конфиг LLM: вендоры (fd.provider.yaml) + каталог моделей (fd.model.yaml).
// Результат разбора — карта «наше имя модели → реквизиты вендора + имя у вендора».
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { TConnectionParam } from 'vv-db-connection';

/** Один вендор: реквизиты доступа. */
export interface TFdProviderConfig {
  baseUrl: string; // напр. https://api.deepseek.com/v1
  apiKey: string;  // ключ API (хранится прямо в yaml)
}

/** fd.provider.yaml → { provider: { <имя вендора>: TFdProviderConfig } } */
export interface TFdProviderRegistry {
  provider: Record<string, TFdProviderConfig>;
}

/** Одна модель: к какому вендору и под каким именем у него. */
export interface TFdModelEntry {
  vendor: string;       // ссылка на provider.<имя>
  vendorModel?: string; // имя у вендора; опущено → совпадает с нашим именем
}

/** fd.model.yaml → { model: { <наше имя>: TFdModelEntry } } */
export interface TFdModelRegistry {
  model: Record<string, TFdModelEntry>;
}

/** Итог резолва: всё, что нужно для обращения к одной модели. */
export interface TFdResolvedModel {
  baseUrl: string;
  apiKey: string;
  vendorModel: string; // имя, передаваемое вендору
}

export function parseProviderConfig(text: string): TFdProviderRegistry {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { provider: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('provider: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'provider') throw new Error(`provider: unknown key "${k}"`);
  }
  const provider = obj.provider ?? {};
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) {
    throw new Error('provider: field "provider" must be an object');
  }
  const cfg: TFdProviderRegistry = { provider: {} };
  for (const [name, pRaw] of Object.entries(provider as Record<string, unknown>)) {
    if (typeof pRaw !== 'object' || pRaw === null || Array.isArray(pRaw)) {
      throw new Error(`provider.${name}: vendor must be an object`);
    }
    const p = pRaw as Record<string, unknown>;
    if (typeof p['base-url'] !== 'string' || p['base-url'] === '') {
      throw new Error(`provider.${name}.base-url: required`);
    }
    if (typeof p['api-key'] !== 'string' || p['api-key'] === '') {
      throw new Error(`provider.${name}.api-key: required`);
    }
    cfg.provider[name] = { baseUrl: p['base-url'], apiKey: p['api-key'] };
  }
  return cfg;
}

export function parseModelConfig(text: string): TFdModelRegistry {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { model: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('model: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'model') throw new Error(`model: unknown key "${k}"`);
  }
  const model = obj.model ?? {};
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new Error('model: field "model" must be an object');
  }
  const cfg: TFdModelRegistry = { model: {} };
  for (const [name, mRaw] of Object.entries(model as Record<string, unknown>)) {
    if (typeof mRaw !== 'object' || mRaw === null || Array.isArray(mRaw)) {
      throw new Error(`model.${name}: model must be an object`);
    }
    const m = mRaw as Record<string, unknown>;
    if (typeof m['vendor'] !== 'string' || m['vendor'] === '') {
      throw new Error(`model.${name}.vendor: required`);
    }
    if (m['vendor-model'] !== undefined && (typeof m['vendor-model'] !== 'string' || m['vendor-model'] === '')) {
      throw new Error(`model.${name}.vendor-model: must be a non-empty string`);
    }
    cfg.model[name] = { vendor: m['vendor'], vendorModel: m['vendor-model'] as string | undefined };
  }
  return cfg;
}

export function loadProviderConfig(path: string): TFdProviderRegistry {
  return parseProviderConfig(readFileSync(path, 'utf8'));
}

export function loadModelConfig(path: string): TFdModelRegistry {
  return parseModelConfig(readFileSync(path, 'utf8'));
}

/** Перекрёстная сверка: каждая модель обязана ссылаться на существующий вендор. */
export function validateModelConfig(
  modelCfg: TFdModelRegistry,
  providerCfg: TFdProviderRegistry,
): Array<{ name: string; error: string }> {
  const errs: Array<{ name: string; error: string }> = [];
  for (const [name, entry] of Object.entries(modelCfg.model)) {
    if (providerCfg.provider[entry.vendor] === undefined) {
      errs.push({ name, error: `vendor "${entry.vendor}" not found in fd.provider.yaml` });
    }
  }
  return errs;
}

/** Резолв модели по нашему имени. null — модель не закреплена. */
export function resolveModel(
  providerCfg: TFdProviderRegistry,
  modelCfg: TFdModelRegistry,
  name: string,
): TFdResolvedModel | null {
  const entry = modelCfg.model[name];
  if (entry === undefined) return null;
  const vendor = providerCfg.provider[entry.vendor];
  if (vendor === undefined) {
    throw new Error(`model ${name}: vendor "${entry.vendor}" not found in fd.provider.yaml`);
  }
  const vendorModel = entry.vendorModel ?? name;
  return { baseUrl: vendor.baseUrl.replace(/\/+$/, ''), apiKey: vendor.apiKey, vendorModel };
}


/** Права роли на инструменты БД (fd.role.yaml: db.allow-tool — плоский список). */
export interface TFdRoleDb {
  /** Разрешённые инструменты БД (camelCase, как в реестре db.ts). */
  allowTool?: string[];
}

/** Одна роль: модель из fd.model.yaml + права на инструменты БД. */
export interface TFdRoleEntry {
  model: string;
  db?: TFdRoleDb;
}

/** fd.role.yaml -> { role: { <роль>: TFdRoleEntry } } */
export interface TFdRoleRegistry {
  role: Record<string, TFdRoleEntry>;
}

/** Один встроенный источник БД в каталоге fd.db.yaml: настройки коннекта прямо в yaml. */
export interface TFdDbServer {
  /** Параметры соединения в формате vv-db-connection (см. toConnectionParam). */
  param: TConnectionParam;
  /** Идентификатор БД для obj-path префикса: base (mssql/pg/fb) или service (ora). */
  name: string | undefined;
}

/** fd.db.yaml -> { db: { connection: TFdDbServer } } (ключ — фиксированное встроенное имя, сейчас один) */
export interface TFdDbConfig {
  db: Record<string, TFdDbServer>;
}

/** Резолв роли с наследованием INSTANCE→FUNC: shallow-merge верхних ключей
 *  (`model`, `db` — отсутствующий берётся от FUNC). `db` целиком от INSTANCE,
 *  если задан (allow-tool не объединяется — замена целиком). */
export function resolveRole(roleCfg: TFdRoleRegistry, role: string): TFdRoleEntry | undefined {
  const inst = roleCfg.role[role];
  const parts = role.split('.');
  const func = parts.length > 2 ? roleCfg.role[parts.slice(0, 2).join('.')] : undefined;
  if (inst === undefined && func === undefined) return undefined;
  return { model: (inst ?? func)!.model, db: inst?.db ?? func?.db };
}

/** Allowlist инструментов роли: db.allow-tool (плоский список). */
export function roleDbAllow(role: TFdRoleEntry): string[] {
  return [...(role.db?.allowTool ?? [])];
}

export function parseRoleConfig(text: string): TFdRoleRegistry {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { role: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('role: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'role') throw new Error(`role: unknown key "${k}"`);
  }
  const role = obj.role ?? {};
  if (typeof role !== 'object' || role === null || Array.isArray(role)) {
    throw new Error('role: field "role" must be an object');
  }
  const cfg: TFdRoleRegistry = { role: {} };
  for (const [name, r] of Object.entries(role as Record<string, unknown>)) {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) {
      throw new Error(`role.${name}: role must be an object`);
    }
    const entry = r as Record<string, unknown>;
    for (const k of Object.keys(entry)) {
      if (k !== 'model' && k !== 'db') throw new Error(`role.${name}: unknown key "${k}"`);
    }
    if (typeof entry.model !== 'string' || entry.model === '') {
      throw new Error(`role.${name}.model: required (non-empty string)`);
    }
    let db: TFdRoleDb | undefined;
    if (entry.db !== undefined) {
      if (typeof entry.db !== 'object' || entry.db === null || Array.isArray(entry.db)) {
        throw new Error(`role.${name}.db: must be an object`);
      }
      const dbe = entry.db as Record<string, unknown>;
      for (const k of Object.keys(dbe)) {
        if (k !== 'allow-tool') throw new Error(`role.${name}.db: unknown key "${k}"`);
      }
      const at = dbe['allow-tool'];
      if (at !== undefined && (!Array.isArray(at) || at.some((t) => typeof t !== 'string'))) {
        throw new Error(`role.${name}.db.allow-tool: must be an array of strings`);
      }
      db = { allowTool: at as string[] | undefined };
    }
    cfg.role[name] = { model: entry.model, db };
  }
  return cfg;
}

const DB_KIND_VALUES = ['mssql', 'pg', 'ora', 'fb'] as const;

/** Преобразует настройки fd.db.yaml (login/base) в TConnectionParam vv-db-connection
 *  (mssql: server + auth.user; pg/ora/fb: host + user; database/service). */
function toConnectionParam(alias: string, kind: string, s: Record<string, unknown>): TConnectionParam {
  const port = s.port as number | undefined;
  const login = s.login as string;
  const password = s.password as string;
  switch (kind) {
    case 'mssql':
      return {
        kind: 'mssql',
        server: s.host as string,
        port,
        database: s.base as string | undefined,
        auth: { kind: 'mssql', user: login, password },
      };
    case 'pg': {
      const base = s.base as string | undefined;
      if (base === undefined) throw new Error(`db.${alias}.base: required for pg`);
      return { kind: 'pg', host: s.host as string, port, database: base, user: login, password };
    }
    case 'fb': {
      const base = s.base as string | undefined;
      if (base === undefined) throw new Error(`db.${alias}.base: required for fb`);
      return { kind: 'fb', host: s.host as string, port, database: base, user: login, password };
    }
    case 'ora': {
      const service = s.service as string | undefined;
      if (service === undefined) throw new Error(`db.${alias}.service: required for ora`);
      return { kind: 'ora', host: s.host as string, port, service, user: login, password };
    }
    default:
      throw new Error(`db.${alias}.kind: unknown "${kind}" (known: mssql, pg, ora, fb)`);
  }
}

export function parseDbConfig(text: string): TFdDbConfig {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { db: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('db: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'db') throw new Error(`db: unknown key "${k}"`);
  }
  const m = obj.db ?? {};
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    throw new Error('db: field "db" must be an object');
  }
  const cfg: TFdDbConfig = { db: {} };
  for (const [alias, sRaw] of Object.entries(m as Record<string, unknown>)) {
    if (typeof sRaw !== 'object' || sRaw === null || Array.isArray(sRaw)) {
      throw new Error(`db.${alias}: server must be an object`);
    }
    const s = sRaw as Record<string, unknown>;
    const KNOWN = ['kind', 'host', 'port', 'login', 'password', 'base', 'service'];
    for (const k of Object.keys(s)) {
      if (!KNOWN.includes(k)) throw new Error(`db.${alias}: unknown key "${k}"`);
    }
    if (typeof s.kind !== 'string' || !DB_KIND_VALUES.includes(s.kind as (typeof DB_KIND_VALUES)[number])) {
      throw new Error(`db.${alias}.kind: must be one of mssql, pg, ora, fb`);
    }
    if (typeof s.host !== 'string' || s.host === '') {
      throw new Error(`db.${alias}.host: must be a non-empty string`);
    }
    if (typeof s.login !== 'string' || s.login === '') {
      throw new Error(`db.${alias}.login: must be a non-empty string`);
    }
    if (typeof s.password !== 'string' || s.password === '') {
      throw new Error(`db.${alias}.password: must be a non-empty string`);
    }
    if (s.port !== undefined && (typeof s.port !== 'number' || !Number.isInteger(s.port) || s.port < 1)) {
      throw new Error(`db.${alias}.port: must be a positive integer`);
    }
    if (s.base !== undefined && (typeof s.base !== 'string' || s.base === '')) {
      throw new Error(`db.${alias}.base: must be a non-empty string`);
    }
    if (s.service !== undefined && (typeof s.service !== 'string' || s.service === '')) {
      throw new Error(`db.${alias}.service: must be a non-empty string`);
    }
    const kind = s.kind as string;
    cfg.db[alias] = {
      param: toConnectionParam(alias, kind, s),
      name: kind === 'ora' ? (s.service as string | undefined) : (s.base as string | undefined),
    };
  }
  return cfg;
}

/** Встроенные инструменты БД (camelCase) — валидные имена для db.allow-tool.
 *  Держать в синхроне с реестром TOOLS в db.ts. */
export const DB_TOOLS = [
  'execSql',
  'getDdl',
  'describeTable',
  'listTables',
  'listViews',
  'listRoutines',
] as const;

/** Сверка ролей (fail-closed): имена инструментов в db.allow-tool должны быть валидными
 *  (опечатка молча сузила бы набор инструментов роли). */
export function validateDbConfig(roleCfg: TFdRoleRegistry): Array<{ name: string; error: string }> {
  const errs: Array<{ name: string; error: string }> = [];
  for (const [role, entry] of Object.entries(roleCfg.role)) {
    for (const t of entry.db?.allowTool ?? []) {
      if (!(DB_TOOLS as readonly string[]).includes(t)) {
        errs.push({
          name: role,
          error: `db.allow-tool: unknown tool "${t}" (known: ${DB_TOOLS.join(', ')})`,
        });
      }
    }
  }
  return errs;
}

export function loadRoleConfig(path: string): TFdRoleRegistry {
  return parseRoleConfig(readFileSync(path, 'utf8'));
}

export function loadDbConfig(path: string): TFdDbConfig {
  return parseDbConfig(readFileSync(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// Манифест flowdini.yaml — «рут» проекта (лежит в корне, как package.json).
// Содержит пути к конфигам + опц. task-dir (корень задач) и knowledge-dir. Имя соединения
// БД (`connection`) здесь НЕ живёт — оно в fd.db.yaml; любой иной ключ — fail-closed.
// ---------------------------------------------------------------------------

/** Манифест проекта: пути к конфигам, относительные к каталогу самого манифеста. */
export interface TFdManifest {
  specConf: string;
  providerConf: string;
  modelConf: string;
  roleConf: string;
  dbConf: string;
  taskDir?: string;
  knowledgeDir?: string;
}

const MANIFEST_KEYS = new Set(['spec-conf', 'provider-conf', 'model-conf', 'role-conf', 'db-conf', 'task-dir', 'knowledge-dir']);
const MANIFEST_REQUIRED = ['spec-conf', 'provider-conf', 'model-conf', 'role-conf', 'db-conf'] as const;

export function parseManifest(text: string): TFdManifest {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) {
    throw new Error('manifest: empty file — spec-conf/provider-conf/model-conf/role-conf/db-conf are required');
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!MANIFEST_KEYS.has(k)) throw new Error(`manifest: unknown key "${k}"`);
  }
  for (const key of MANIFEST_REQUIRED) {
    if (typeof obj[key] !== 'string' || obj[key] === '') {
      throw new Error(`manifest.${key}: required (non-empty path)`);
    }
  }
  let taskDir: string | undefined;
  if (obj['task-dir'] !== undefined) {
    if (typeof obj['task-dir'] !== 'string' || obj['task-dir'] === '') {
      throw new Error('manifest.task-dir: must be a non-empty string');
    }
    taskDir = obj['task-dir'];
  }
  let knowledgeDir: string | undefined;
  if (obj['knowledge-dir'] !== undefined) {
    if (typeof obj['knowledge-dir'] !== 'string' || obj['knowledge-dir'] === '') {
      throw new Error('manifest.knowledge-dir: must be a non-empty string');
    }
    knowledgeDir = obj['knowledge-dir'];
  }
  return {
    specConf: obj['spec-conf'] as string,
    providerConf: obj['provider-conf'] as string,
    modelConf: obj['model-conf'] as string,
    roleConf: obj['role-conf'] as string,
    dbConf: obj['db-conf'] as string,
    taskDir,
    knowledgeDir,
  };
}

export function loadManifest(path: string): TFdManifest {
  return parseManifest(readFileSync(path, 'utf8'));
}

/** Поиск flowdini.yaml вверх от startDir (включительно) до корня файловой системы. */
export function findManifest(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, 'flowdini.yaml');
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
