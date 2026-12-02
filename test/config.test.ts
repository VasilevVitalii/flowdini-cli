import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseProviderConfig,
  parseModelConfig,
  parseRoleConfig,
  parseMcpConfig,
  parseManifest,
  findManifest,
  validateModelConfig,
  validateMcpConfig,
  resolveModel,
  resolveRole,
  roleMcpAllow,
} from '../src/config.js';

describe('parseProviderConfig', () => {
  it('парсит валидный конфиг', () => {
    const cfg = parseProviderConfig(
      'provider:\n  deepseek:\n    baseUrl: https://api.deepseek.com/v1\n    apiKey: sk-test\n',
    );
    expect(cfg.provider.deepseek.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(cfg.provider.deepseek.apiKey).toBe('sk-test');
  });

  it('пустой текст → пустые вендоры', () => {
    expect(parseProviderConfig('').provider).toEqual({});
  });

  it('без baseUrl → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x:\n    apiKey: k\n')).toThrow(/baseUrl/);
  });

  it('без apiKey → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x:\n    baseUrl: u\n')).toThrow(/apiKey/);
  });

  it('корень не объект → ошибка', () => {
    expect(() => parseProviderConfig('- a\n')).toThrow(/корень/);
  });

  it('вендор не объект (null) → ошибка', () => {
    expect(() => parseProviderConfig('provider:\n  x: null\n')).toThrow(/объектом/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseProviderConfig('provider: {}\nmodels: {}\n')).toThrow(/неизвестный ключ/);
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
      'model:\n  claude-sonnet:\n    vendor: routerai\n    vendorModel: ~anthropic/claude-sonnet-latest\n',
    );
    expect(cfg.model['claude-sonnet'].vendorModel).toBe('~anthropic/claude-sonnet-latest');
  });

  it('пустой текст → пустые модели', () => {
    expect(parseModelConfig('').model).toEqual({});
  });

  it('без vendor → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x:\n    vendorModel: m\n')).toThrow(/vendor/);
  });

  it('пустой vendorModel → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x:\n    vendor: v\n    vendorModel: ""\n')).toThrow(/vendorModel/);
  });

  it('корень не объект → ошибка', () => {
    expect(() => parseModelConfig('- a\n')).toThrow(/корень/);
  });

  it('модель не объект (null) → ошибка', () => {
    expect(() => parseModelConfig('model:\n  x: null\n')).toThrow(/объектом/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseModelConfig('model: {}\nprovider: {}\n')).toThrow(/неизвестный ключ/);
  });
});

describe('resolveModel', () => {
  it('резолвит модель, обрезает трейлинг-слеш, vendorModel = наше имя по умолчанию', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    baseUrl: https://x/v1/\n    apiKey: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(resolveModel(pc, mc, 'm1')).toEqual({ baseUrl: 'https://x/v1', apiKey: 'k', vendorModel: 'm1' });
  });

  it('подставляет vendorModel-алиас', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    baseUrl: https://x/v1\n    apiKey: k\n');
    const mc = parseModelConfig('model:\n  claude-sonnet:\n    vendor: p\n    vendorModel: ~a/claude\n');
    expect(resolveModel(pc, mc, 'claude-sonnet')).toEqual({
      baseUrl: 'https://x/v1',
      apiKey: 'k',
      vendorModel: '~a/claude',
    });
  });

  it('модель не закреплена → null', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    baseUrl: https://x\n    apiKey: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(resolveModel(pc, mc, 'm2')).toBeNull();
  });

  it('vendor не существует → ошибка', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    baseUrl: https://x\n    apiKey: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: ghost\n');
    expect(() => resolveModel(pc, mc, 'm1')).toThrow(/ghost/);
  });
});

describe('validateModelConfig', () => {
  it('все vendor существуют → пусто', () => {
    const pc = parseProviderConfig('provider:\n  p:\n    baseUrl: https://x\n    apiKey: k\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: p\n');
    expect(validateModelConfig(mc, pc)).toEqual([]);
  });

  it('vendor не существует → ошибка', () => {
    const pc = parseProviderConfig('provider: {}\n');
    const mc = parseModelConfig('model:\n  m1:\n    vendor: ghost\n');
    expect(validateModelConfig(mc, pc)).toEqual([
      { name: 'm1', error: 'vendor «ghost» не найден в fd.provider.yaml' },
    ]);
  });
});

describe('parseRoleConfig', () => {
  it('парсит роль → модель + права MCP', () => {
    const cfg = parseRoleConfig(
      'role:\n  AI.CODER:\n    model: deepseek-v4-pro\n    mcp:\n      database:\n        allow: [execute_sql, get_definition]\n',
    );
    expect(cfg.role['AI.CODER'].model).toBe('deepseek-v4-pro');
    expect(cfg.role['AI.CODER'].mcp?.database.allow).toEqual(['execute_sql', 'get_definition']);
  });

  it('роль без mcp → mcp undefined', () => {
    const cfg = parseRoleConfig('role:\n  AI.WRITER:\n    model: deepseek-v4-pro\n');
    expect(cfg.role['AI.WRITER'].mcp).toBeUndefined();
  });

  it('пустой текст → пустые роли', () => {
    expect(parseRoleConfig('').role).toEqual({});
  });

  it('без model → ошибка', () => {
    expect(() => parseRoleConfig('role:\n  AI.CODER: {}\n')).toThrow(/model/);
  });

  it('неизвестный ключ верхнего уровня → ошибка', () => {
    expect(() => parseRoleConfig('role: {}\nmodel: {}\n')).toThrow(/неизвестный ключ/);
  });

  it('allow не массив строк → ошибка', () => {
    expect(() =>
      parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    mcp:\n      database:\n        allow: [1]\n'),
    ).toThrow(/массивом строк/);
  });
});

describe('resolveRole', () => {
  const cfg = parseRoleConfig(
    'role:\n  AI.CODER:\n    model: base\n    mcp:\n      database:\n        allow: [execute_sql]\n' +
      '  AI.CODER.JUNIOR:\n    model: junior\n' +
      '  AI.CODER.SENIOR:\n    model: senior\n    mcp:\n      database:\n        allow: [get_definition]\n',
  );

  it('INSTANCE без своей записи наследует model/mcp от FUNC', () => {
    const r = resolveRole(cfg, 'AI.CODER.APPRENTICE')!;
    expect(r.model).toBe('base');
    expect(r.mcp?.database.allow).toEqual(['execute_sql']);
  });

  it('INSTANCE со своей записью: model свой, mcp (отсутствует) от FUNC', () => {
    const r = resolveRole(cfg, 'AI.CODER.JUNIOR')!;
    expect(r.model).toBe('junior');
    expect(r.mcp?.database.allow).toEqual(['execute_sql']);
  });

  it('mcp у INSTANCE задан — заменяет FUNC целиком (allow не объединяется)', () => {
    const r = resolveRole(cfg, 'AI.CODER.SENIOR')!;
    expect(r.model).toBe('senior');
    expect(r.mcp?.database.allow).toEqual(['get_definition']);
  });

  it('нет ни INSTANCE, ни FUNC → undefined', () => {
    expect(resolveRole(cfg, 'AI.UNKNOWN')).toBeUndefined();
  });
});

describe('roleMcpAllow', () => {
  it('объединяет allow по всем серверам', () => {
    const r = parseRoleConfig(
      'role:\n  AI.CODER:\n    model: m\n    mcp:\n      database:\n        allow: [a, b]\n      files:\n        allow: [b, c]\n',
    ).role['AI.CODER'];
    expect(roleMcpAllow(r)).toEqual(['a', 'b', 'c']);
  });

  it('без mcp → пустой список', () => {
    const r = parseRoleConfig('role:\n  AI.WRITER:\n    model: m\n').role['AI.WRITER'];
    expect(roleMcpAllow(r)).toEqual([]);
  });
});

describe('parseMcpConfig', () => {
  it('парсит каталог серверов (алиас → config + connection)', () => {
    const cfg = parseMcpConfig('mcp:\n  database:\n    config: ../.connect.json\n    connection: mssql\n');
    expect(cfg.mcp.database.config).toBe('../.connect.json');
    expect(cfg.mcp.database.connection).toBe('mssql');
  });

  it('сервер без config (объявлен, но не подключён)', () => {
    const cfg = parseMcpConfig('mcp:\n  database: {}\n');
    expect(cfg.mcp.database.config).toBeUndefined();
    expect(cfg.mcp.database.connection).toBeUndefined();
  });

  it('пустой текст → пустой каталог', () => {
    expect(parseMcpConfig('').mcp).toEqual({});
  });

  it('неизвестный ключ сервера → ошибка', () => {
    expect(() => parseMcpConfig('mcp:\n  database:\n    server: s\n')).toThrow(/неизвестный ключ/);
  });

  it('config не строка → ошибка', () => {
    expect(() => parseMcpConfig('mcp:\n  database:\n    config: [1]\n')).toThrow(/config/);
  });

  it('connection не строка → ошибка', () => {
    expect(() => parseMcpConfig('mcp:\n  database:\n    connection: [1]\n')).toThrow(/connection/);
  });
});

describe('validateMcpConfig', () => {
  const mcp = parseMcpConfig('mcp:\n  database:\n    config: ../.connect.json\n');

  it('роль ссылается на объявленный сервер — ошибок нет', () => {
    const role = parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    mcp:\n      database:\n        allow: [execute_sql]\n');
    expect(validateMcpConfig(mcp, role)).toEqual([]);
  });

  it('роль ссылается на необъявленный сервер — висячая ссылка (fail-closed)', () => {
    const role = parseRoleConfig('role:\n  AI.CODER:\n    model: m\n    mcp:\n      files:\n        allow: [read]\n');
    const errs = validateMcpConfig(mcp, role);
    expect(errs).toHaveLength(1);
    expect(errs[0].name).toBe('AI.CODER');
    expect(errs[0].error).toMatch(/files/);
  });
});

describe('parseManifest', () => {
  it('парсит полный манифест', () => {
    const m = parseManifest(
      'spec: flowdini/fd.spec.yaml\nprovider: flowdini/fd.provider.yaml\nmodel: flowdini/fd.model.yaml\nrole: flowdini/fd.role.yaml\nmcp: flowdini/fd.mcp.yaml\nvaultRoot: flowdini/knowledge\nmaxSteps: 20\n',
    );
    expect(m.spec).toBe('flowdini/fd.spec.yaml');
    expect(m.provider).toBe('flowdini/fd.provider.yaml');
    expect(m.model).toBe('flowdini/fd.model.yaml');
    expect(m.role).toBe('flowdini/fd.role.yaml');
    expect(m.mcp).toBe('flowdini/fd.mcp.yaml');
    expect(m.vaultRoot).toBe('flowdini/knowledge');
    expect(m.maxSteps).toBe(20);
  });

  it('минимальный манифест (без опций)', () => {
    const m = parseManifest('spec: a\nprovider: b\nmodel: c\nrole: d\nmcp: e\n');
    expect(m.vaultRoot).toBeUndefined();
    expect(m.maxSteps).toBeUndefined();
  });

  it('пустой текст → ошибка', () => {
    expect(() => parseManifest('')).toThrow(/manifest/);
  });

  it('неизвестный ключ (connection) → ошибка', () => {
    expect(() =>
      parseManifest('spec: a\nprovider: b\nmodel: c\nrole: d\nmcp: e\nconnection: aw\n'),
    ).toThrow(/неизвестный ключ «connection»/);
  });

  it('обязательный путь отсутствует → ошибка', () => {
    expect(() => parseManifest('spec: a\nprovider: b\nmodel: c\nrole: d\n')).toThrow(/mcp/);
  });

  it('maxSteps не целое → ошибка', () => {
    expect(() => parseManifest('spec: a\nprovider: b\nmodel: c\nrole: d\nmcp: e\nmaxSteps: 1.5\n')).toThrow(/maxSteps/);
  });

  it('maxSteps < 1 → ошибка', () => {
    expect(() => parseManifest('spec: a\nprovider: b\nmodel: c\nrole: d\nmcp: e\nmaxSteps: 0\n')).toThrow(/maxSteps/);
  });
});

describe('findManifest', () => {
  it('находит flowdini.yaml вверх от подкаталога', () => {
    const root = mkdtempSync(join(tmpdir(), 'fd-manifest-'));
    try {
      const sub = join(root, 'a', 'b');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(root, 'flowdini.yaml'), 'spec: s\nprovider: p\nmodel: m\nrole: r\nmcp: mcp\n');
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
