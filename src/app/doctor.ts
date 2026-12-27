/**
 * Сценарий `doctor` (v5 §8): проверка конфигурации (манифест + шесть конфигов +
 * кросс-сверка моделей) без запуска шага.
 */
import { findManifest, loadSetting } from '../adapters/config.js';
import type { TCliOutput } from '../cli/output.js';

export function doctor(cwd: string, output: TCliOutput): number {
    const manifestPath = findManifest(cwd);
    if (manifestPath === null) {
        output.error('E_MANIFEST_NOT_FOUND: flowdini.yaml (поиск вверх от cwd)');
        return 1;
    }
    const loaded = loadSetting(manifestPath);
    if (!loaded.ok) {
        output.error(loaded.error);
        return 1;
    }
    output.stdout(`manifest:   ${manifestPath}`);
    output.stdout(`roles:      ${Object.keys(loaded.setting.fdRole.role).length}`);
    output.stdout(`models:     ${Object.keys(loaded.setting.fdModel.model).length}`);
    output.stdout(`providers:  ${Object.keys(loaded.setting.fdProvider.provider).length}`);
    output.stdout(`db sources: ${Object.keys(loaded.setting.fdDb.db).length}`);
    output.stdout(`secrets:    ${loaded.secrets.count}`);
    output.stdout('конфигурация в порядке');
    return 0;
}
