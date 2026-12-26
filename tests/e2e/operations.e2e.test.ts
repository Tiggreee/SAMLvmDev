import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'crypto';
import samlify from 'samlify';
import { buildApp } from '../../src/main';
import { createFastifyServer } from '../../src/bootstrap';
import { validateEnv } from '../../src/infrastructure/config/EnvConfig';
import { MaintenanceService } from '../../src/application/services/MaintenanceService';
import { InMemoryAuditLogRepository } from '../../src/infrastructure/persistence/memory/InMemoryRepositories';
import type { IdPConfig } from '../../src/shared/types/saml.types';
import { selfSignedPair } from '../../examples/mock-idp';
import { ADMIN_KEY, Browser, Company, TMP } from '../helpers/gateway';

const { ServiceProvider } = samlify;
const DAY = 24 * 60 * 60 * 1000;
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

let sp: { key: string; cert: string };
let production: Record<string, string>;
beforeAll(() => {
  sp = selfSignedPair(TMP, 'sp');
  production = {
    NODE_ENV: 'production', TRUST_PROXY: '1', DATABASE_URL: 'postgresql://db/x',
    SESSION_SECRET: 's'.repeat(40), OIDC_SIGNING_KEY: signingKey,
    // Uno en PEM y otro en base64: se aceptan ambos.
    SAML_SP_CERT: sp.cert, SAML_SP_KEY: Buffer.from(sp.key).toString('base64'),
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('Configuración', () => {
  it('en producción exige lo que no tiene sustituto seguro', () => {
    expect(validateEnv(production).spKey).toBe(sp.key);
    for (const name of ['TRUST_PROXY', 'DATABASE_URL', 'SESSION_SECRET', 'OIDC_SIGNING_KEY']) {
      expect(() => validateEnv({ ...production, [name]: '' })).toThrow(name);
    }
  });

  it('rechaza un certificado que no corresponde a la clave', () => {
    const other = selfSignedPair(TMP, 'sp-otro');
    expect(() => validateEnv({ ...production, SAML_SP_CERT: other.cert })).toThrow('does not match');
  });
});

describe('Servidor', () => {
  const server = async (changes: Record<string, string>, checks = {}): Promise<FastifyInstance> => {
    const env = validateEnv({ ...production, LOG_LEVEL: 'silent', ...changes });
    const app = await createFastifyServer(env, { checks });
    app.get('/ip', async (request) => request.ip);
    app.get('/boom', async () => {
      throw new Error('contraseña de la base: 1234');
    });
    return app;
  };

  it.each([
    ['1', '198.51.100.7'],
    ['false', '127.0.0.1'],
  ])('con TRUST_PROXY=%s la IP del cliente es %s', async (trust, expected) => {
    const app = await server({ TRUST_PROXY: trust });
    // El cliente inventó la primera; el proxy añadió la segunda.
    const headers = { 'x-forwarded-for': '1.2.3.4, 198.51.100.7' };
    expect((await app.inject({ url: '/ip', headers })).body).toBe(expected);
  });

  it('no revela errores internos en producción', async () => {
    const res = await (await server({})).inject('/boom');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('1234');
  });

  it('las métricas piden token', async () => {
    expect((await (await server({})).inject('/metrics')).statusCode).toBe(404);
    const token = 't'.repeat(24);
    const app = await server({ METRICS_TOKEN: token });
    expect((await app.inject('/metrics')).statusCode).toBe(401);
    const res = await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('/ready responde 503 si falla un servicio; /health sigue en 200', async () => {
    const app = await server({}, { redis: () => Promise.reject(new Error('caído')), postgres: async () => 1 });
    const res = await app.inject('/ready');
    expect(res.statusCode).toBe(503);
    expect(res.json().checks).toEqual({ redis: 'unavailable', postgres: 'ok' });
    expect((await app.inject('/health')).statusCode).toBe(200);
  });
});

describe('Opciones SAML', () => {
  const start = async (options: Record<string, string>) => {
    for (const [name, value] of Object.entries({
      ADMIN_API_KEY: ADMIN_KEY, SAML_SP_CERT: sp.cert, SAML_SP_KEY: sp.key, ...options,
    })) vi.stubEnv(name, value);
    const app = await buildApp();
    return { app, company: await Company.create(app, 'Acme') };
  };

  it('firma la solicitud de login cuando se activa', async () => {
    const { app, company } = await start({ SAML_SIGN_AUTHN_REQUESTS: 'true' });
    const res = await app.inject(`/saml/t/acme/login?idp=${company.idpId}`);
    const url = new URL(String(res.headers.location));
    expect(url.searchParams.get('Signature')).toBeTruthy();
    expect(company.spMetadata).toContain('AuthnRequestsSigned="true"');
    await app.close();
  });

  it('acepta una assertion cifrada y rechaza la que llega sin cifrar', async () => {
    const { app, company } = await start({ SAML_ENCRYPT_ASSERTIONS: 'true' });
    const plain = await company.idp.loginResponse(company.spMetadata, { email: 'ana@acme.test' });
    expect(ServiceProvider({ metadata: company.spMetadata }).entityMeta.getX509Certificate('encryption')).toBeTruthy();
    const encrypted = await company.idp.encrypt(company.spMetadata, plain);
    expect(Buffer.from(encrypted, 'base64').toString()).not.toContain('ana@acme.test');
    const browser = new Browser(app);
    const ok = await browser.postForm(company.acs, { SAMLResponse: encrypted });
    expect([ok.statusCode, ok.body]).toEqual([302, '']);
    expect((await browser.get('/dashboard')).json().email).toBe('ana@acme.test');
    const other = await company.idp.loginResponse(company.spMetadata, { email: 'ana@acme.test' });
    expect((await browser.postForm(company.acs, { SAMLResponse: other })).statusCode).toBe(400);
    await app.close();
  });
});

describe('Mantenimiento diario', () => {
  it('borra auditoría vencida y avisa de certificados por vencer', async () => {
    const audit = new InMemoryAuditLogRepository();
    const now = Date.now();
    for (const [id, days] of [['viejo', 100], ['nuevo', 1]] as const) {
      await audit.save({
        id, timestamp: new Date(now - days * DAY), eventType: 'LOGOUT', userId: 'u', status: 'SUCCESS',
      });
    }
    const expiry: Record<string, number> = { pronto: 10, lejos: 300 };
    const configs = Object.keys(expiry).map((id) => ({ id, enabled: true }) as IdPConfig);
    const metrics: string[] = [];
    const report = await new MaintenanceService(
      audit,
      { getAll: async () => configs } as never,
      ({ id }) => new Date(now + expiry[id] * DAY),
      (id) => metrics.push(id),
      90
    ).run();
    expect(report.deletedAuditLogs).toBe(1);
    expect(report.expiringCertificates.map((c) => c.idpId)).toEqual(['pronto']);
    expect(metrics).toEqual(['pronto', 'lejos']);
    expect((await audit.findByUserId('u')).map((log) => log.id)).toEqual(['nuevo']);
  });
});
