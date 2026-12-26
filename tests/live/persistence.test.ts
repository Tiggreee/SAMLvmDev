// Pruebas contra PostgreSQL y Redis reales. Se activan con TEST_DATABASE_URL y
// TEST_REDIS_URL; la base debe ser desechable, porque se vacía al empezar.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'crypto';
import { buildApp } from '../../src/main';
import {
  createPostgresPool,
  migrateDatabase,
  PostgresPool,
} from '../../src/infrastructure/persistence/database/PostgresPool';
import { MIGRATIONS } from '../../src/infrastructure/persistence/database/Migrations';
import { ADMIN_KEY, admin, Browser, Company } from '../helpers/gateway';

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
const ana = { email: 'ana@acme.test', groups: ['ventas'] };

describe.skipIf(!TEST_DATABASE_URL || !TEST_REDIS_URL)('Con PostgreSQL y Redis reales', () => {
  let db: PostgresPool;
  let a: FastifyInstance;
  let b: FastifyInstance;
  let acme: Company;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    db = createPostgresPool(TEST_DATABASE_URL!);
    await db.query('DROP TABLE IF EXISTS schema_migrations, audit_logs, idp_configs, tenants, oidc_clients');

    // Una base de la versión anterior: tablas sin registro de migraciones y un
    // IdP de empresa guardado sin su tenant.
    for (const statement of MIGRATIONS[0].statements) await db.query(statement);
    await db.query(
      `INSERT INTO idp_configs (id, name, entity_id, sso_url, identifier_format, certificate_path)
       VALUES ('viejo', 'Viejo', 'https://viejo.test', 'https://viejo.test/sso', 'x', 'x')`
    );

    // Dos instancias que arrancan a la vez, como en un despliegue real.
    [a, b] = await Promise.all([buildApp(), buildApp()]);
    await Promise.all([a.ready(), b.ready()]);
    acme = await Company.create(a, 'Acme');
  });

  afterAll(async () => {
    await Promise.all([a?.close(), b?.close(), db?.end()]);
  });

  it('aplica cada migración una vez aunque arranquen dos instancias', async () => {
    const { rows } = await db.query('SELECT id FROM schema_migrations ORDER BY id');
    expect(rows).toEqual(MIGRATIONS.map(({ id }) => ({ id })));
    expect(await migrateDatabase(db)).toEqual([]);
  });

  it('no trata como global un IdP antiguo guardado sin empresa', async () => {
    expect((await a.inject('/saml/login?idp=viejo')).statusCode).toBe(400);
    expect((await a.inject('/saml/login-options')).json().idps).toEqual([]);
  });

  it('/ready confirma ambos servicios', async () => {
    const res = await a.inject('/ready');
    expect(res.statusCode).toBe(200);
    expect(res.json().checks).toEqual({ postgres: 'ok', redis: 'ok' });
  });

  it('un login iniciado en una instancia termina en la otra', async () => {
    const start = await new Browser(a).get(`/saml/t/acme/login?idp=${acme.idpId}`);
    const browser = new Browser(b);
    browser.cookies.set('saml_flow', start.cookies[0].value);
    const form = await acme.answer(String(start.headers.location), ana);
    expect((await browser.postForm(acme.acs, form)).statusCode).toBe(302);

    const onA = new Browser(a);
    onA.cookies.set('sessionId', browser.cookies.get('sessionId')!);
    expect((await onA.get('/dashboard')).json().email).toBe(ana.email);
  });

  it('una respuesta SAML se acepta en una sola instancia', async () => {
    const form = { SAMLResponse: await acme.idp.loginResponse(acme.spMetadata, ana) };
    const results = await Promise.all([a, b, a, b].map((app) => new Browser(app).postForm(acme.acs, form)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([302, 400, 400, 400]);
  });

  it('un código OIDC se canjea una sola vez entre instancias', async () => {
    const client = (await admin(a, 'POST', `/tenants/${acme.id}/clients`, {
      name: 'App', redirectUris: ['https://app.test/cb'],
    })).json();
    const verifier = randomBytes(32).toString('base64url');
    const browser = new Browser(a);
    await acme.login(browser, ana);
    const back = await browser.get(`/oidc/authorize?${new URLSearchParams({
      response_type: 'code', client_id: client.id, redirect_uri: 'https://app.test/cb', scope: 'openid groups',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })}`);
    const code = new URL(String(back.headers.location)).searchParams.get('code')!;
    const results = await Promise.all([a, b, a, b].map((app) => new Browser(app).postForm('/oidc/token', {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'https://app.test/cb',
      client_id: client.id, client_secret: client.clientSecret,
    })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400, 400, 400]);
  });

  it('cerrar el acceso en una instancia aplica de inmediato en la otra', async () => {
    const company = await Company.create(a, 'Morosa');
    await admin(a, 'PATCH', `/tenants/${company.id}`, { enabled: false });
    expect((await b.inject(`/saml/t/${company.slug}/login?idp=${company.idpId}`)).statusCode).toBe(403);
  });

  it('tras reiniciar, la empresa y su IdP siguen funcionando', async () => {
    await b.close();
    b = await buildApp();
    const browser = new Browser(b);
    const start = await browser.get(`/saml/t/acme/login?idp=${acme.idpId}`);
    const form = await acme.answer(String(start.headers.location), ana);
    expect((await browser.postForm(acme.acs, form)).statusCode).toBe(302);
  });
});
