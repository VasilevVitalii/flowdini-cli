import { describe, it, expect } from 'vitest';
import { scanSecrets, SecretRegistry } from '../src/adapters/redact.js';

describe('scanSecrets', () => {
    it('собирает api-key / password', () => {
        const out = new Set<string>();
        scanSecrets('provider:\n  x:\n    api-key: "sk-123456"\n    base-url: https://x\n', out);
        expect(out.has('sk-123456')).toBe(true);
    });

    it('ключ с дефисом password и незакавыченным значением', () => {
        const out = new Set<string>();
        scanSecrets('db:\n  src:\n    password: supersecret1\n', out);
        expect(out.has('supersecret1')).toBe(true);
    });

    it('пропускает заглушки (<...>, ${ENV}) и несекретные ключи', () => {
        const out = new Set<string>();
        scanSecrets(
            'provider:\n  x:\n    api-key: ${ENV_VAR}\n    base-url: https://x\n    password: <...>\n    token: ""\n',
            out,
        );
        expect(out.size).toBe(0);
    });

    it('короткие значения (<4) не регистрируются', () => {
        const out = new Set<string>();
        scanSecrets('x:\n  password: abc\n', out);
        expect(out.size).toBe(0);
    });
});

describe('SecretRegistry', () => {
    it('redact заменяет все вхождения', () => {
        const r = new SecretRegistry();
        r.addValue('sk-secret-abc');
        expect(r.redact('key sk-secret-abc and sk-secret-abc again')).toBe('key [REDACTED] and [REDACTED] again');
        expect(r.count).toBe(1);
    });

    it('addFromTexts собирает из текстов конфигов', () => {
        const r = new SecretRegistry();
        r.addFromTexts(['provider:\n  x:\n    api-key: "abcd1234"\n']);
        expect(r.redact('token=abcd1234')).toBe('token=[REDACTED]');
    });

    it('пустое значение не добавляется', () => {
        const r = new SecretRegistry();
        r.addValue('${ENV}');
        r.addValue('<...>');
        r.addValue('abc');
        expect(r.count).toBe(0);
    });
});
