import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findManifest, knowledgeRoot, loadSetting, resolveModelForRole, tasksRoot } from '../src/adapters/config.js';

function writeConfigs(dir: string, overrides: Record<string, string> = {}): void {
    const defaults: Record<string, string> = {
        'flowdini.yaml': [
            'spec-conf: fd.spec.yaml',
            'provider-conf: fd.provider.yaml',
            'model-conf: fd.model.yaml',
            'role-conf: fd.role.yaml',
            'db-conf: fd.db.yaml',
            'task-dir: tasks',
            'knowledge-dir: knowledge',
        ].join('\n'),
        'fd.spec.yaml': 'spec: {}\n',
        'fd.provider.yaml': 'provider:\n  deepseek:\n    base-url: https://api.deepseek.com\n    api-key: sk-secret-123\n',
        'fd.model.yaml': 'model:\n  deepseek-v4-pro:\n    vendor: deepseek\n    vendor-model: deepseek-chat\n',
        'fd.role.yaml': 'role:\n  AI.WRITER:\n    model: deepseek-v4-pro\n',
        'fd.db.yaml': 'db:\n  src:\n    kind: mssql\n    host: localhost\n    login: sa\n    password: db-pass-42\n',
    };
    for (const [name, content] of Object.entries({ ...defaults, ...overrides })) {
        writeFileSync(join(dir, name), content);
    }
}

function tmp(): string {
    return mkdtempSync(join(tmpdir(), 'fd-config-'));
}

describe('findManifest', () => {
    it('находит flowdini.yaml вверх от подкаталога', () => {
        const dir = tmp();
        try {
            writeConfigs(dir);
            mkdirSync(join(dir, 'tasks', 't'), { recursive: true });
            expect(findManifest(join(dir, 'tasks', 't'))).toBe(join(dir, 'flowdini.yaml'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('null, когда манифеста нет', () => {
        const dir = tmp();
        try {
            expect(findManifest(dir)).toBeNull();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('loadSetting', () => {
    it('собирает шесть конфигов и извлекает секреты', () => {
        const dir = tmp();
        try {
            writeConfigs(dir);
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            expect(r.ok).toBe(true);
            if (!r.ok) return;
            expect(r.setting.fdProvider.provider.deepseek.baseUrl).toBe('https://api.deepseek.com');
            expect(r.setting.fdModel.model['deepseek-v4-pro'].vendor).toBe('deepseek');
            expect(r.setting.fdRole.role['AI.WRITER'].model).toBe('deepseek-v4-pro');
            expect(r.setting.fdDb.db.src.kind).toBe('mssql');
            expect(r.secrets.count).toBeGreaterThanOrEqual(2); // api-key + db password
            expect(r.secrets.redact('key=sk-secret-123')).toBe('key=[REDACTED]');
            // toSetting → TSetting для движка
            const s = r.setting.toSetting();
            expect(s.root).toBeDefined();
            expect(s.fdProvider).toBeDefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('отсутствующий конфиг → E_CONFIG_READ', () => {
        const dir = tmp();
        try {
            writeConfigs(dir);
            rmSync(join(dir, 'fd.db.yaml'));
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error).toContain('E_CONFIG_READ');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('вендор модели не задекларирован → E_MODEL_VENDOR', () => {
        const dir = tmp();
        try {
            writeConfigs(dir, {
                'fd.model.yaml': 'model:\n  m:\n    vendor: ghost\n',
            });
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error).toContain('E_MODEL_VENDOR');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('resolveModelForRole', () => {
    function setting() {
        const dir = tmp();
        writeConfigs(dir);
        const r = loadSetting(join(dir, 'flowdini.yaml'));
        if (!r.ok) throw new Error('bad fixture');
        return { dir, r };
    }

    it('роль → модель → вендор', () => {
        const { dir, r } = setting();
        try {
            const m = resolveModelForRole(r.setting, 'AI.WRITER');
            expect('error' in m).toBe(false);
            if (!('error' in m)) {
                expect(m.name).toBe('deepseek-v4-pro');
                expect(m.baseUrl).toBe('https://api.deepseek.com');
                expect(m.vendorModel).toBe('deepseek-chat');
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('нет роли → E_ROLE_MODEL', () => {
        const { dir, r } = setting();
        try {
            const m = resolveModelForRole(r.setting, 'AI.NOBODY');
            expect('error' in m).toBe(true);
            if ('error' in m) expect(m.error).toContain('E_ROLE_MODEL');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('FUNC-наследование (AI.CODER.SENIOR → AI.CODER)', () => {
        const dir = tmp();
        try {
            writeConfigs(dir, {
                'fd.role.yaml': 'role:\n  AI.CODER:\n    model: deepseek-v4-pro\n',
            });
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            if (!r.ok) throw new Error('bad fixture');
            const m = resolveModelForRole(r.setting, 'AI.CODER.SENIOR');
            expect('error' in m).toBe(false);
            if (!('error' in m)) expect(m.name).toBe('deepseek-v4-pro');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('tasksRoot / knowledgeRoot', () => {
    it('пути относительно каталога манифеста', () => {
        const dir = tmp();
        try {
            writeConfigs(dir);
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            if (!r.ok) throw new Error('bad fixture');
            expect(tasksRoot(dir, r.setting.root)).toBe(join(dir, 'tasks'));
            expect(knowledgeRoot(dir, r.setting.root)).toBe(join(dir, 'knowledge'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('knowledge-dir не задан → null; task-dir по умолчанию tasks', () => {
        const dir = tmp();
        try {
            writeConfigs(dir, {
                'flowdini.yaml': [
                    'spec-conf: fd.spec.yaml',
                    'provider-conf: fd.provider.yaml',
                    'model-conf: fd.model.yaml',
                    'role-conf: fd.role.yaml',
                    'db-conf: fd.db.yaml',
                ].join('\n'),
            });
            const r = loadSetting(join(dir, 'flowdini.yaml'));
            if (!r.ok) throw new Error('bad fixture');
            expect(knowledgeRoot(dir, r.setting.root)).toBeNull();
            expect(tasksRoot(dir, r.setting.root)).toBe(join(dir, 'tasks'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
