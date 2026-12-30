/**
 * Загрузка шести файлов конфигурации через парсеры движка (v5 §2.2). Здесь не
 * парсится YAML — это делает движок; модуль читает файлы, собирает TSetting,
 * проводит кросс-сверку моделей и извлекает секреты для редакции вывода.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
    TSetting,
    TSettingFdDb,
    TSettingFdModel,
    TSettingFdProvider,
    TSettingFdRole,
    TSettingFdSpec,
    TSettingRoot,
} from './engine-settings.js';
import { fdResolveRole, fdSetting, fdValidateModel } from './engine-settings.js';
import { SecretRegistry } from './redact.js';

export const MANIFEST_NAME = 'flowdini.yaml';

/** Собранные настройки: все шесть разделов обязательны (в отличие от частичного TSetting). */
export interface TResolvedSetting {
    root: TSettingRoot;
    fdSpec: TSettingFdSpec;
    fdProvider: TSettingFdProvider;
    fdModel: TSettingFdModel;
    fdRole: TSettingFdRole;
    fdDb: TSettingFdDb;
    /** Вход движка: тот же объект как TSetting. */
    toSetting(): TSetting;
}

export type TSettingLoadResult =
    | { ok: true; setting: TResolvedSetting; secrets: SecretRegistry }
    | { ok: false; error: string };

function readText(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return null;
    }
}

/** Поиск flowdini.yaml вверх от startDir (включительно) до корня файловой системы. */
export function findManifest(startDir: string): string | null {
    let dir = resolve(startDir);
    for (;;) {
        const candidate = join(dir, MANIFEST_NAME);
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/** Читает и разбирает шесть конфигов; ошибка — код + имя файла (без содержимого). */
export function loadSetting(manifestPath: string): TSettingLoadResult {
    const manifestDir = dirname(manifestPath);
    const secrets = new SecretRegistry();

    const rootText = readText(manifestPath);
    if (rootText === null) return { ok: false, error: `E_MANIFEST_READ: ${MANIFEST_NAME}` };
    secrets.addFromTexts([rootText]);
    const rootRes = fdSetting.rootParse(rootText);
    if (!rootRes.ok) return { ok: false, error: secrets.redact(`E_MANIFEST_PARSE: ${MANIFEST_NAME}: ${rootRes.error}`) };
    const root = rootRes.result;

    const load = <T>(
        rel: string,
        parse: (text: string) => { ok: true; result: T } | { ok: false; error: string },
    ): { ok: true; result: T } | { ok: false; error: string } => {
        const path = resolve(manifestDir, rel);
        const text = readText(path);
        if (text === null) return { ok: false, error: `E_CONFIG_READ: ${rel}` };
        secrets.addFromTexts([text]);
        const r = parse(text);
        if (!r.ok) return { ok: false, error: secrets.redact(`E_CONFIG_PARSE: ${rel}: ${r.error}`) };
        return r;
    };

    const fdSpec = load(root.specConf, fdSetting.fdSpecParse);
    if (!fdSpec.ok) return fdSpec;
    const fdProvider = load(root.providerConf, fdSetting.fdProviderParse);
    if (!fdProvider.ok) return fdProvider;
    const fdModel = load(root.modelConf, fdSetting.fdModelParse);
    if (!fdModel.ok) return fdModel;
    const fdRole = load(root.roleConf, fdSetting.fdRoleParse);
    if (!fdRole.ok) return fdRole;
    const fdDb = load(root.dbConf, fdSetting.fdDbParse);
    if (!fdDb.ok) return fdDb;

    // Точные секреты из разобранных конфигов (мимо regex-эвристики и isEmpty):
    // apiKey каждого провайдера и password каждого источника БД + их JSON-форма
    // (ошибки БД печатаются через JSON.stringify).
    for (const p of Object.values(fdProvider.result.provider)) {
        if (typeof p.apiKey === 'string' && p.apiKey !== '') {
            secrets.addValue(p.apiKey);
            secrets.addValue(JSON.stringify(p.apiKey).slice(1, -1)); // экранированная форма без кавычек
        }
    }
    for (const d of Object.values(fdDb.result.db)) {
        if (typeof d.password === 'string' && d.password !== '') {
            secrets.addValue(d.password);
            secrets.addValue(JSON.stringify(d.password).slice(1, -1));
        }
    }

    for (const err of fdValidateModel(fdModel.result, fdProvider.result)) {
        return { ok: false, error: secrets.redact(`E_MODEL_VENDOR: ${err.name}: ${err.error}`) };
    }

    const s: TResolvedSetting = {
        root,
        fdSpec: fdSpec.result,
        fdProvider: fdProvider.result,
        fdModel: fdModel.result,
        fdRole: fdRole.result,
        fdDb: fdDb.result,
        toSetting() {
            return { root, fdSpec: s.fdSpec, fdProvider: s.fdProvider, fdModel: s.fdModel, fdRole: s.fdRole, fdDb: s.fdDb };
        },
    };
    return { ok: true, setting: s, secrets };
}

/** Корень каталога задач (root.task-dir, по умолчанию `tasks`). */
export function tasksRoot(manifestDir: string, root: TSettingRoot): string {
    return resolve(manifestDir, root.taskDir ?? 'tasks');
}

/** Корень knowledge (root.knowledge-dir) или null, если не задан. */
export function knowledgeRoot(manifestDir: string, root: TSettingRoot): string | null {
    return root.knowledgeDir !== undefined ? resolve(manifestDir, root.knowledgeDir) : null;
}

/** Резолв роли в модель: fd.role → fd.model → fd.provider (fail-soft). */
export interface TResolvedModel {
    /** Наше имя модели (ключ fd.model.yaml). */
    name: string;
    baseUrl: string;
    apiKey: string;
    vendorModel: string;
}

export function resolveModelForRole(s: TResolvedSetting, role: string): TResolvedModel | { error: string } {
    const entry = fdResolveRole(s.fdRole, role);
    if (entry === undefined || entry.model === '') {
        return { error: `E_ROLE_MODEL: role ${role} not found in fd.role.yaml` };
    }
    if (!Object.prototype.hasOwnProperty.call(s.fdModel.model, entry.model)) {
        return { error: `E_ROLE_MODEL: model "${entry.model}" not found in fd.model.yaml` };
    }
    const model = s.fdModel.model[entry.model];
    const vendor = Object.prototype.hasOwnProperty.call(s.fdProvider.provider, model.vendor)
        ? s.fdProvider.provider[model.vendor]
        : undefined;
    if (vendor === undefined) return { error: `E_ROLE_MODEL: vendor "${model.vendor}" not found in fd.provider.yaml` };
    return {
        name: entry.model,
        baseUrl: vendor.baseUrl.replace(/\/+$/, ''),
        apiKey: vendor.apiKey,
        vendorModel: model.vendorModel ?? entry.model,
    };
}
