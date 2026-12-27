/**
 * Единственный файл, импортирующий ЗНАЧЕНИЯ из движка для разбора настроек
 * (v5 §2.1). CLI обращается только к этим обёрткам — прямых импортов движка
 * в других модулях нет (кроме ports/engine-contract.ts — только типы).
 */
import { setting, validateSettingModel, resolveRole } from 'flowdini-engine';
import type {
    TResult,
    TSetting,
    TSettingFdDb,
    TSettingFdDbServer,
    TSettingFdModel,
    TSettingFdProvider,
    TSettingFdRole,
    TSettingFdRoleEntry,
    TSettingFdSpec,
    TSettingRoot,
} from '../ports/engine-contract.js';

/** Шесть парсеров конфигов (каждый возвращает TResult<T>). */
export const fdSetting = {
    rootParse: setting.rootParse,
    fdSpecParse: setting.fdSpecParse,
    fdProviderParse: setting.fdProviderParse,
    fdModelParse: setting.fdModelParse,
    fdRoleParse: setting.fdRoleParse,
    fdDbParse: setting.fdDbParse,
};

/** Кросс-сверка моделей и провайдеров (список { name, error }). */
export const fdValidateModel = validateSettingModel;

/** Резолв роли с наследованием INSTANCE → FUNC. */
export const fdResolveRole = resolveRole;

export type {
    TResult,
    TSetting,
    TSettingFdDb,
    TSettingFdDbServer,
    TSettingFdModel,
    TSettingFdProvider,
    TSettingFdRole,
    TSettingFdRoleEntry,
    TSettingFdSpec,
    TSettingRoot,
};
