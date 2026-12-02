// Конфиг LLM: вендоры (fd.provider.yaml) + каталог моделей (fd.model.yaml).
// Результат разбора — карта «наше имя модели → реквизиты вендора + имя у вендора».
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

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


/** Права роли на инструменты одного встроенного MCP-сервера (алиас из fd.mcp.yaml). */
export interface TFdRoleMcpAllow {
  allow?: string[];
}

/** Одна роль: модель из fd.model.yaml + права на инструменты встроенных MCP-серверов. */
export interface TFdRoleEntry {
  model: string;
  mcp?: Record<string, TFdRoleMcpAllow>;
}

/** fd.role.yaml -> { role: { <роль>: TFdRoleEntry } } */
export interface TFdRoleRegistry {
  role: Record<string, TFdRoleEntry>;
}

/** Один встроенный MCP-сервер в каталоге fd.mcp.yaml. */
export interface TFdMcpServer {
  /** Путь к конфигу сервера (.connect.json): абсолютный или относительный к каталогу fd.mcp.yaml. */
  configDir?: string;
  /** Имя соединения внутри конфига сервера — передаётся инструментам как аргумент `connection`. */
  connection?: string;
}

/** fd.mcp.yaml -> { mcp: { <алиас>: TFdMcpServer } } */
export interface TFdMcpConfig {
  mcp: Record<string, TFdMcpServer>;
}

/** Резолв роли с наследованием INSTANCE→FUNC: shallow-merge верхних ключей
 *  (`model`, `mcp` — отсутствующий берётся от FUNC). `mcp` целиком от INSTANCE,
 *  если задан; массив `allow` внутри сервера не объединяется (замена целиком). */
export function resolveRole(roleCfg: TFdRoleRegistry, role: string): TFdRoleEntry | undefined {
  const inst = roleCfg.role[role];
  const parts = role.split('.');
  const func = parts.length > 2 ? roleCfg.role[parts.slice(0, 2).join('.')] : undefined;
  if (inst === undefined && func === undefined) return undefined;
  return { model: (inst ?? func)!.model, mcp: inst?.mcp ?? func?.mcp };
}

/** Плоский allowlist инструментов роли: объединение `allow` по всем серверам `mcp.<алиас>`. */
export function roleMcpAllow(role: TFdRoleEntry): string[] {
  const names = new Set<string>();
  for (const server of Object.values(role.mcp ?? {})) {
    for (const t of server.allow ?? []) names.add(t);
  }
  return [...names];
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
      if (k !== 'model' && k !== 'mcp') throw new Error(`role.${name}: unknown key "${k}"`);
    }
    if (typeof entry.model !== 'string' || entry.model === '') {
      throw new Error(`role.${name}.model: required (non-empty string)`);
    }
    let mcp: Record<string, TFdRoleMcpAllow> | undefined;
    if (entry.mcp !== undefined) {
      if (typeof entry.mcp !== 'object' || entry.mcp === null || Array.isArray(entry.mcp)) {
        throw new Error(`role.${name}.mcp: must be an object`);
      }
      mcp = {};
      for (const [alias, aeRaw] of Object.entries(entry.mcp as Record<string, unknown>)) {
        if (typeof aeRaw !== 'object' || aeRaw === null || Array.isArray(aeRaw)) {
          throw new Error(`role.${name}.mcp.${alias}: must be an object`);
        }
        const ae = aeRaw as Record<string, unknown>;
        for (const k of Object.keys(ae)) {
          if (k !== 'allow') throw new Error(`role.${name}.mcp.${alias}: unknown key "${k}"`);
        }
        if (ae.allow !== undefined && (!Array.isArray(ae.allow) || ae.allow.some((t) => typeof t !== 'string'))) {
          throw new Error(`role.${name}.mcp.${alias}.allow: must be an array of strings`);
        }
        mcp[alias] = { allow: ae.allow as string[] | undefined };
      }
    }
    cfg.role[name] = { model: entry.model, mcp };
  }
  return cfg;
}

export function parseMcpConfig(text: string): TFdMcpConfig {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { mcp: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('mcp: root must be an object (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'mcp') throw new Error(`mcp: unknown key "${k}"`);
  }
  const m = obj.mcp ?? {};
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    throw new Error('mcp: field "mcp" must be an object');
  }
  const cfg: TFdMcpConfig = { mcp: {} };
  for (const [alias, sRaw] of Object.entries(m as Record<string, unknown>)) {
    if (typeof sRaw !== 'object' || sRaw === null || Array.isArray(sRaw)) {
      throw new Error(`mcp.${alias}: server must be an object`);
    }
    const s = sRaw as Record<string, unknown>;
    for (const k of Object.keys(s)) {
      if (k !== 'config-dir' && k !== 'connection') throw new Error(`mcp.${alias}: unknown key "${k}"`);
    }
    if (s['config-dir'] !== undefined && (typeof s['config-dir'] !== 'string' || s['config-dir'] === '')) {
      throw new Error(`mcp.${alias}.config-dir: must be a non-empty string`);
    }
    if (s.connection !== undefined && (typeof s.connection !== 'string' || s.connection === '')) {
      throw new Error(`mcp.${alias}.connection: must be a non-empty string`);
    }
    cfg.mcp[alias] = {
      configDir: s['config-dir'] as string | undefined,
      connection: s.connection as string | undefined,
    };
  }
  return cfg;
}

/** Сверка MCP-конфигов (fail-closed): роль ссылается на сервер, которого нет
 *  в каталоге fd.mcp.yaml — висячая ссылка role→server, ошибка на старте. */
export function validateMcpConfig(
  mcpCfg: TFdMcpConfig,
  roleCfg: TFdRoleRegistry,
): Array<{ name: string; error: string }> {
  const errs: Array<{ name: string; error: string }> = [];
  for (const [role, entry] of Object.entries(roleCfg.role)) {
    for (const alias of Object.keys(entry.mcp ?? {})) {
      if (mcpCfg.mcp[alias] === undefined) {
        errs.push({ name: role, error: `mcp.${alias}: server not declared in fd.mcp.yaml` });
      }
    }
  }
  return errs;
}

export function loadRoleConfig(path: string): TFdRoleRegistry {
  return parseRoleConfig(readFileSync(path, 'utf8'));
}

export function loadMcpConfig(path: string): TFdMcpConfig {
  return parseMcpConfig(readFileSync(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// Манифест flowdini.yaml — «рут» проекта (лежит в корне, как package.json).
// Содержит пути к конфигам + опц. task-dir (корень задач) и vault-dir. Имя соединения
// БД (`connection`) здесь НЕ живёт — оно в fd.mcp.yaml; любой иной ключ — fail-closed.
// ---------------------------------------------------------------------------

/** Манифест проекта: пути к конфигам, относительные к каталогу самого манифеста. */
export interface TFdManifest {
  specConf: string;
  providerConf: string;
  modelConf: string;
  roleConf: string;
  mcpConf: string;
  taskDir?: string;
  vaultDir?: string;
}

const MANIFEST_KEYS = new Set(['spec-conf', 'provider-conf', 'model-conf', 'role-conf', 'mcp-conf', 'task-dir', 'vault-dir']);
const MANIFEST_REQUIRED = ['spec-conf', 'provider-conf', 'model-conf', 'role-conf', 'mcp-conf'] as const;

export function parseManifest(text: string): TFdManifest {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) {
    throw new Error('manifest: empty file — spec-conf/provider-conf/model-conf/role-conf/mcp-conf are required');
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
  let vaultDir: string | undefined;
  if (obj['vault-dir'] !== undefined) {
    if (typeof obj['vault-dir'] !== 'string' || obj['vault-dir'] === '') {
      throw new Error('manifest.vault-dir: must be a non-empty string');
    }
    vaultDir = obj['vault-dir'];
  }
  return {
    specConf: obj['spec-conf'] as string,
    providerConf: obj['provider-conf'] as string,
    modelConf: obj['model-conf'] as string,
    roleConf: obj['role-conf'] as string,
    mcpConf: obj['mcp-conf'] as string,
    taskDir,
    vaultDir,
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
