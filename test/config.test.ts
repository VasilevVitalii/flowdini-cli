import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseProviderConfig,
  parseModelConfig,
  parseRoleConfig,
  parseDbConfig,
  parseManifest,
  findManifest,
  validateModelConfig,
  validateDbConfig,
  resolveModel,
  resolveRole,
  roleDbAllow,
} from '../src/config.js';

describe('parseProviderConfig', () => {
  it('парсит валидный конфиг', () => {
    const cfg = parseProviderConfig(
      'provider:\n  deepseek:\n    base-url: https://api.deepseek.com/v1\n    api-key: sk-test\n',
    );
    expect(cfg.provider.deepseek.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(cfg.provider.deepseek.apiKey).toBe('sk-test');
  });

  it('пустой текст → пустые вендоры', () => {
    expect(parseProviderConfig('').provider).toEqual({});
  });

  it('без baseUrl → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x:\n    api-key: k\n')).toThrow(/base-url/);
  });

  it('без apiKey → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x:\n    base-url: u\n')).toThrow(/api-key/);
  });

  it('корень не объект → ошибка', () => {
    expect(() => parseProviderConfig('- a\n')).toThrow(/root/);
  });

  it('вендор не объект (null) → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x: null\n')).toThrow(/must be an object/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseProviderConfig('provider: {}\nmodels: {}\n')).toThrow(/unknown key/);
  });
});

describe('parseModelConfig', () => {
  it('парсит валидный конфиг (vendorModel по умолчанию отсутствует)', () => {
    const cfg = parseModelConfig('model:\n  deepseek-v4-pro:\n    vendor: deepseek\n');
    expect(cfg.model['deepseek-v4-pro'].vendor).toBe('deepseek');
    expect(cfg.model['deepseek-v4-pro'].vendorModel).toBeUndefined();
  });

  it('парсит алиас vendorModel', () => {
    const cfg = parseModelConfig(
      'model:\n  claude-sonnet:\n    vendor: routerai\n    vendor-model: ~anthropic/claude-sonnet-latest\n',
    );
    expect(cfg.model['claude-sonnet'].vendorModel).toBe('~anthropic/claude-sonnet-latest');
  });

  it('пустой текст → пустые модели', () => {
    expect(parseModelConfig('').model).toEqual({});
  });

  it('без vendor → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x:\n    vendor-model: m\n')).toThrow(/vendor/);
  });

  it('пустой vendorModel → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x:\n    vendor: v\n    vendor-model: ""\n')).toThrow(/vendor-model/);
  });

  it('корень не объект → ошибка', () => {
    expect(() => parseModelConfig('- a\n')).toThrow(/root/);
  });

  it('модель не объект (null) → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x: null\n')).toThrow(/must be an object/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseModelConfig('model: {}\nprovider: {}\n')).toThrow(/unknown key/);
  });
});

describe('resolveModel', () => {
  it('резолвит модель, обрезает трейлинг-слеш, vendorModel = наше имя по умолчанию', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    base-url: https://x/v1/\n    api-key: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(resolveModel(pc, mc, 'm1')).toEqual({ baseUrl: 'https://x/v1', apiKey: 'k', vendorModel: 'm1' });
  });

  it('подставляет vendorModel-алиас', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    base-url: https://x/v1\n    api-key: k\n');
    const mc = parseModelConfig('model:\n  claude-sonnet:\n    vendor: p\n    vendor-model: ~a/claude\n');
    expect(resolveModel(pc, mc, 'claude-sonnet')).toEqual({
      baseUrl: 'https://x/v1',
      apiKey: 'k',
      vendorModel: '~a/claude',
    });
  });

  it('модель не закреплена → null', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    base-url: https://x\n    api-key: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(resolveModel(pc, mc, 'm2')).toBeNull();
  });

  it('vendor не существует → ошибка', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    base-url: https://x\n    api-key: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: ghost\n');
    expect(() => resolveModel(pc, mc, 'm1')).toThrow(/ghost/);
  });
});

describe('validateModelConfig', () => {
  it('все vendor существуют → пусто', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    base-url: https://x\n    api-key: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(validateModelConfig(mc, pc)).toEqual([]);
  });

  it('vendor не существует → ошибка', () => {
    const pc = parseProviderConfig('provider: {}\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: ghost\n');
    expect(validateModelConfig(mc, pc)).toEqual([
      { name: 'm1', error: 'vendor "ghost" not found in fd.provider.yaml' },
    ]);
  });
});

describe('parseRoleConfig', () => {
  it('парсит роль → модель + права DB', () => {
    const cfg = parseRoleConfig(
      'role:\n  AI.CODER:\n    model: deepseek-v4-pro\n    db:\n      database:\n        allow: [execSql, getDdl]\n',
    );
    expect(cfg.role['AI.CODER'].model).toBe('deepseek-v4-pro');
    expect(cfg.role['AI.CODER'].db?.database.allow).toEqual(['execSql', 'getDdl']);
  });

  it('роль без db → db undefined', () => {
    const cfg = parseRoleConfig('role:\n  AI.WRITER:\n    model: deepseek-v4-pro\n');
    expect(cfg.role['AI.WRITER'].db).toBeUndefined();
  });

  it('пустой текст → пустые роли', () => {
    expect(parseRoleConfig('').role).toEqual({});
  });

  it('без model → ошибка', () => {
    expect(() => parseRoleConfig('role:\n  AI.CODER: {}\n')).toThrow(/model/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseRoleConfig('role: {}\nmodel: {}\n')).toThrow(/unknown key/);
  });

  it('allow не массив строк → ошибка', () => {
    expect(() =>
      parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    db:\n      database:\n        allow: [1]\n'),
    ).toThrow(/array of strings/);
  });
});

describe('resolveRole', () => {
  const cfg = parseRoleConfig(
    'role:\n  AI.CODER:\n    model: base\n    db:\n      database:\n        allow: [execSql]\n' +
      '  AI.CODER.JUNIOR:\n    model: junior\n' +
      '  AI.CODER.SENIOR:\n    model: senior\n    db:\n      database:\n        allow: [getDdl]\n',
  );

  it('INSTANCE без своей записи наследует model/db от FUNC', () => {
    const r = resolveRole(cfg, 'AI.CODER.APPRENTICE')!;
    expect(r.model).toBe('base');
    expect(r.db?.database.allow).toEqual(['execSql']);
  });

  it('INSTANCE со своей записью: model свой, db (отсутствует) от FUNC', () => {
    const r = resolveRole(cfg, 'AI.CODER.JUNIOR')!;
    expect(r.model).toBe('junior');
    expect(r.db?.database.allow).toEqual(['execSql']);
  });

  it('db у INSTANCE задан — заменяет FUNC целиком (allow не объединяется)', () => {
    const r = resolveRole(cfg, 'AI.CODER.SENIOR')!;
    expect(r.model).toBe('senior');
    expect(r.db?.database.allow).toEqual(['getDdl']);
  });

  it('нет ни INSTANCE, ни FUNC → undefined', () => {
    expect(resolveRole(cfg, 'AI.UNKNOWN')).toBeUndefined();
  });
});

describe('roleDbAllow', () => {
  it('объединяет allow по всем серверам', () => {
    const r = parseRoleConfig(
      'role:\n  AI.CODER:\n    model: m\n    db:\n      database:\n        allow: [a, b]\n      files:\n        allow: [b, c]\n',
    ).role['AI.CODER'];
    expect(roleDbAllow(r)).toEqual(['a', 'b', 'c']);
  });

  it('без db → пустой список', () => {
    const r = parseRoleConfig('role:\n  AI.WRITER:\n    model: m\n').role['AI.WRITER'];
    expect(roleDbAllow(r)).toEqual([]);
  });
});

describe('parseDbConfig', () => {
  it('парсит каталог серверов (алиас → config + connection)', () => {
    const cfg = parseDbConfig('db:\n  database:\n    config-dir: ../.connect.json\n    connection: mssql\n');
    expect(cfg.db.database.configDir).toBe('../.connect.json');
    expect(cfg.db.database.connection).toBe('mssql');
  });

  it('сервер без config (объявлен, но не подключён)', () => {
    const cfg = parseDbConfig('db:\n  database: {}\n');
    expect(cfg.db.database.configDir).toBeUndefined();
    expect(cfg.db.database.connection).toBeUndefined();
  });

  it('пустой текст → пустой каталог', () => {
    expect(parseDbConfig('').db).toEqual({});
  });

  it('неизвестный ключ сервера → ошибка', () => {
    expect(() => parseDbConfig('db:\n  database:\n    server: s\n')).toThrow(/unknown key/);
  });

  it('config не строка → ошибка', () => {
    expect(() => parseDbConfig('db:\n  database:\n    config-dir: [1]\n')).toThrow(/config-dir/);
  });

  it('connection не строка → ошибка', () => {
    expect(() => parseDbConfig('db:\n  database:\n    connection: [1]\n')).toThrow(/connection/);
  });
});

describe('validateDbConfig', () => {
  const db = parseDbConfig('db:\n  database:\n    config-dir: ../.connect.json\n');

  it('роль ссылается на объявленный сервер — ошибок нет', () => {
    const role = parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    db:\n      database:\n        allow: [execSql]\n');
    expect(validateDbConfig(db, role)).toEqual([]);
  });

  it('роль ссылается на необъявленный сервер — висячая ссылка (fail-closed)', () => {
    const role = parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    db:\n      files:\n        allow: [read]\n');
    const errs = validateDbConfig(db, role);
    expect(errs).toHaveLength(1);
    expect(errs[0].name).toBe('AI.CODER');
    expect(errs[0].error).toMatch(/files/);
  });
});

describe('parseManifest', () => {
  it('парсит полный манифест', () => {
    const m = parseManifest(
      'spec-conf: flowdini/fd.spec.yaml\nprovider-conf: flowdini/fd.provider.yaml\nmodel-conf: flowdini/fd.model.yaml\nrole-conf: flowdini/fd.role.yaml\ndb-conf: flowdini/fd.db.yaml\ntask-dir: tasks\nknowledge-dir: flowdini/knowledge\n',
    );
    expect(m.specConf).toBe('flowdini/fd.spec.yaml');
    expect(m.providerConf).toBe('flowdini/fd.provider.yaml');
    expect(m.modelConf).toBe('flowdini/fd.model.yaml');
    expect(m.roleConf).toBe('flowdini/fd.role.yaml');
    expect(m.dbConf).toBe('flowdini/fd.db.yaml');
    expect(m.taskDir).toBe('tasks');
    expect(m.knowledgeDir).toBe('flowdini/knowledge');
  });

  it('минимальный манифест (без опций)', () => {
    const m = parseManifest('spec-conf: a\nprovider-conf: b\nmodel-conf: c\nrole-conf: d\ndb-conf: e\n');
    expect(m.taskDir).toBeUndefined();
    expect(m.knowledgeDir).toBeUndefined();
  });

  it('пустой текст → ошибка', () => {
    expect(() => parseManifest('')).toThrow(/manifest/);
  });

  it('неизвестный ключ (connection) → ошибка', () => {
    expect(() =>
      parseManifest('spec-conf: a\nprovider-conf: b\nmodel-conf: c\nrole-conf: d\ndb-conf: e\nconnection: aw\n'),
    ).toThrow(/unknown key "connection"/);
  });

  it('обязательный путь отсутствует → ошибка', () => {
    expect(() => parseManifest('spec-conf: a\nprovider-conf: b\nmodel-conf: c\nrole-conf: d\n')).toThrow(/db-conf/);
  });

  it('task пустая строка → ошибка', () => {
    expect(() => parseManifest('spec-conf: a\nprovider-conf: b\nmodel-conf: c\nrole-conf: d\ndb-conf: e\ntask-dir: \n')).toThrow(/task-dir/);
  });
});

describe('findManifest', () => {
  it('находит flowdini.yaml вверх от подкаталога', () => {
    const root = mkdtempSync(join(tmpdir(), 'fd-manifest-'));
    try {
      const sub = join(root, 'a', 'b');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(root, 'flowdini.yaml'), 'spec-conf: s\nprovider-conf: p\nmodel-conf: m\nrole-conf: r\ndb-conf: db\n');
      expect(findManifest(sub)).toBe(join(root, 'flowdini.yaml'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('нет манифеста → null', () => {
    const root = mkdtempSync(join(tmpdir(), 'fd-nomanifest-'));
    try {
      const sub = join(root, 'x', 'y');
      mkdirSync(sub, { recursive: true });
      expect(findManifest(sub)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
