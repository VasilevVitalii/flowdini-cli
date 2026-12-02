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
    throw new Error('provider: корень должен быть объектом (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'provider') throw new Error(`provider: неизвестный ключ «${k}»`);
  }
  const provider = obj.provider ?? {};
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) {
    throw new Error('provider: поле provider должно быть объектом');
  }
  const cfg: TFdProviderRegistry = { provider: provider as Record<string, TFdProviderConfig> };
  for (const [name, p] of Object.entries(cfg.provider)) {
    if (typeof p !== 'object' || p === null || Array.isArray(p)) {
      throw new Error(`provider.${name}: вендор должен быть объектом`);
    }
    if (typeof p.baseUrl !== 'string' || p.baseUrl === '') {
      throw new Error(`provider.${name}.baseUrl: обязателен`);
    }
    if (typeof p.apiKey !== 'string' || p.apiKey === '') {
      throw new Error(`provider.${name}.apiKey: обязателен`);
    }
  }
  return cfg;
}

export function parseModelConfig(text: string): TFdModelRegistry {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) return { model: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('model: корень должен быть объектом (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'model') throw new Error(`model: неизвестный ключ «${k}»`);
  }
  const model = obj.model ?? {};
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new Error('model: поле model должно быть объектом');
  }
  const cfg: TFdModelRegistry = { model: model as Record<string, TFdModelEntry> };
  for (const [name, m] of Object.entries(cfg.model)) {
    if (typeof m !== 'object' || m === null || Array.isArray(m)) {
      throw new Error(`model.${name}: модель должна быть объектом`);
    }
    if (typeof m.vendor !== 'string' || m.vendor === '') {
      throw new Error(`model.${name}.vendor: обязателен`);
    }
    if (m.vendorModel !== undefined && (typeof m.vendorModel !== 'string' || m.vendorModel === '')) {
      throw new Error(`model.${name}.vendorModel: должен быть непустой строкой`);
    }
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
      errs.push({ name, error: `vendor «${entry.vendor}» не найден в fd.provider.yaml` });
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
    throw new Error(`model ${name}: vendor «${entry.vendor}» не найден в fd.provider.yaml`);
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
  config?: string;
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
    throw new Error('role: корень должен быть объектом (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'role') throw new Error(`role: неизвестный ключ «${k}»`);
  }
  const role = obj.role ?? {};
  if (typeof role !== 'object' || role === null || Array.isArray(role)) {
    throw new Error('role: поле role должно быть объектом');
  }
  const cfg: TFdRoleRegistry = { role: {} };
  for (const [name, r] of Object.entries(role as Record<string, unknown>)) {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) {
      throw new Error(`role.${name}: роль должна быть объектом`);
    }
    const entry = r as Record<string, unknown>;
    for (const k of Object.keys(entry)) {
      if (k !== 'model' && k !== 'mcp') throw new Error(`role.${name}: неизвестный ключ «${k}»`);
    }
    if (typeof entry.model !== 'string' || entry.model === '') {
      throw new Error(`role.${name}.model: обязателен (непустая строка)`);
    }
    let mcp: Record<string, TFdRoleMcpAllow> | undefined;
    if (entry.mcp !== undefined) {
      if (typeof entry.mcp !== 'object' || entry.mcp === null || Array.isArray(entry.mcp)) {
        throw new Error(`role.${name}.mcp: должен быть объектом`);
      }
      mcp = {};
      for (const [alias, aeRaw] of Object.entries(entry.mcp as Record<string, unknown>)) {
        if (typeof aeRaw !== 'object' || aeRaw === null || Array.isArray(aeRaw)) {
          throw new Error(`role.${name}.mcp.${alias}: должен быть объектом`);
        }
        const ae = aeRaw as Record<string, unknown>;
        for (const k of Object.keys(ae)) {
          if (k !== 'allow') throw new Error(`role.${name}.mcp.${alias}: неизвестный ключ «${k}»`);
        }
        if (ae.allow !== undefined && (!Array.isArray(ae.allow) || ae.allow.some((t) => typeof t !== 'string'))) {
          throw new Error(`role.${name}.mcp.${alias}.allow: должен быть массивом строк`);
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
    throw new Error('mcp: корень должен быть объектом (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'mcp') throw new Error(`mcp: неизвестный ключ «${k}»`);
  }
  const m = obj.mcp ?? {};
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    throw new Error('mcp: поле mcp должно быть объектом');
  }
  const cfg: TFdMcpConfig = { mcp: {} };
  for (const [alias, sRaw] of Object.entries(m as Record<string, unknown>)) {
    if (typeof sRaw !== 'object' || sRaw === null || Array.isArray(sRaw)) {
      throw new Error(`mcp.${alias}: сервер должен быть объектом`);
    }
    const s = sRaw as Record<string, unknown>;
    for (const k of Object.keys(s)) {
      if (k !== 'config' && k !== 'connection') throw new Error(`mcp.${alias}: неизвестный ключ «${k}»`);
    }
    if (s.config !== undefined && (typeof s.config !== 'string' || s.config === '')) {
      throw new Error(`mcp.${alias}.config: должен быть непустой строкой`);
    }
    if (s.connection !== undefined && (typeof s.connection !== 'string' || s.connection === '')) {
      throw new Error(`mcp.${alias}.connection: должен быть непустой строкой`);
    }
    cfg.mcp[alias] = {
      config: s.config as string | undefined,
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
        errs.push({ name: role, error: `mcp.${alias}: сервер не объявлен в fd.mcp.yaml` });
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
// Содержит пути к пяти конфигам + опц. vaultRoot/maxSteps. Имя соединения БД
// (`connection`) здесь НЕ живёт — оно в fd.mcp.yaml; любой иной ключ — fail-closed.
// ---------------------------------------------------------------------------

/** Манифест проекта: пути к конфигам, относительные к каталогу самого манифеста. */
export interface TFdManifest {
  spec: string;
  provider: string;
  model: string;
  role: string;
  mcp: string;
  vaultRoot?: string;
  maxSteps?: number;
}

const MANIFEST_KEYS = new Set(['spec', 'provider', 'model', 'role', 'mcp', 'vaultRoot', 'maxSteps']);
const MANIFEST_REQUIRED = ['spec', 'provider', 'model', 'role', 'mcp'] as const;

export function parseManifest(text: string): TFdManifest {
  const raw = parseYaml(text) as unknown;
  if (raw === null || raw === undefined) {
    throw new Error('manifest: пустой файл — обязательны spec/provider/model/role/mcp');
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest: корень должен быть объектом (mapping)');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!MANIFEST_KEYS.has(k)) throw new Error(`manifest: неизвестный ключ «${k}»`);
  }
  for (const key of MANIFEST_REQUIRED) {
    if (typeof obj[key] !== 'string' || obj[key] === '') {
      throw new Error(`manifest.${key}: обязателен (непустой путь)`);
    }
  }
  let vaultRoot: string | undefined;
  if (obj.vaultRoot !== undefined) {
    if (typeof obj.vaultRoot !== 'string' || obj.vaultRoot === '') {
      throw new Error('manifest.vaultRoot: должен быть непустой строкой');
    }
    vaultRoot = obj.vaultRoot;
  }
  let maxSteps: number | undefined;
  if (obj.maxSteps !== undefined) {
    if (typeof obj.maxSteps !== 'number' || !Number.isInteger(obj.maxSteps) || obj.maxSteps < 1) {
      throw new Error('manifest.maxSteps: должно быть целым >= 1');
    }
    maxSteps = obj.maxSteps;
  }
  return {
    spec: obj.spec as string,
    provider: obj.provider as string,
    model: obj.model as string,
    role: obj.role as string,
    mcp: obj.mcp as string,
    vaultRoot,
    maxSteps,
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
