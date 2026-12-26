import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/main';
import { ADMIN_KEY, admin, BASE_URL, Browser, Company } from '../helpers/gateway';

const ana = { email: 'ana@acme.test', firstName: 'Ana', groups: ['ventas', 'mx'] };

describe('Login por empresa', () => {
  let app: FastifyInstance;
  let acme: Company;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    app = await buildApp();
    acme = await Company.create(app, 'Acme');
  });
  afterAll(() => app.close());

  it('publica metadata propia, con el ACS de la empresa', async () => {
    expect(acme.spMetadata).toContain(`Location="${BASE_URL}/saml/t/acme/acs"`);
    expect(acme.spMetadata).toContain(`Location="${BASE_URL}/saml/t/acme/slo"`);
  });

  it('completa el login, cambia la sesión y muestra quién entró', async () => {
    const browser = new Browser(app);
    const res = await acme.login(browser, ana);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/dashboard');
    expect((await browser.get('/dashboard')).json()).toMatchObject({
      authenticated: true,
      email: ana.email,
      idp: acme.idpId,
    });
  });

  it('la cookie del login puede volver en el POST del IdP; la de sesión no es SameSite=None', async () => {
    const start = await app.inject(`/saml/t/acme/login?idp=${acme.idpId}`);
    expect(start.cookies).toHaveLength(1);
    expect(start.cookies[0]).toMatchObject({
      name: 'saml_flow', sameSite: 'None', secure: true, httpOnly: true,
    });
    const session = (await acme.login(new Browser(app), ana)).cookies.find((c) => c.name === 'sessionId');
    expect(session).toMatchObject({ sameSite: 'Lax', httpOnly: true });
  });

  it('acepta un login iniciado desde el IdP', async () => {
    const res = await new Browser(app).postForm(acme.acs, {
      SAMLResponse: await acme.idp.loginResponse(acme.spMetadata, ana),
    });
    expect(res.statusCode).toBe(302);
  });

  it('rechaza en el ACS general una respuesta del IdP de una empresa', async () => {
    const globalMetadata = (await app.inject('/saml/metadata')).body;
    const form = { SAMLResponse: await acme.idp.loginResponse(globalMetadata, ana) };
    expect((await new Browser(app).postForm('/saml/acs', form)).statusCode).toBe(400);
    expect((await new Browser(app).postForm(`/saml/acs?idp=${acme.idpId}`, form)).statusCode).toBe(400);
    expect((await app.inject(`/saml/login?idp=${acme.idpId}`)).statusCode).toBe(400);
    expect((await app.inject('/saml/login-options')).json().idps).not.toContain(acme.idpId);
  });

  it('una empresa no puede entrar por la ruta de otra', async () => {
    const other = await Company.create(app, 'Otra');
    const res = await new Browser(app).postForm(other.acs, {
      SAMLResponse: await acme.idp.loginResponse(other.spMetadata, ana),
    });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    ['otra audiencia que contiene la nuestra', { audience: `${BASE_URL}.evil.test` }],
    ['otro destinatario', { recipient: `${BASE_URL}/saml/acs` }],
    ['vencida', { notOnOrAfter: new Date(Date.now() - 120_000) }],
    ['otro emisor', { issuer: 'https://otro.idp.test/metadata' }],
  ])('rechaza una respuesta firmada con %s', async (_name, overrides) => {
    expect((await acme.login(new Browser(app), ana, overrides)).statusCode).toBe(400);
  });

  it('tolera un desfase de reloj menor a un minuto', async () => {
    const overrides = { notOnOrAfter: new Date(Date.now() - 20_000) };
    expect((await acme.login(new Browser(app), ana, overrides)).statusCode).toBe(302);
  });

  it('rechaza una respuesta con DOCTYPE', async () => {
    const xml = Buffer.from(await acme.idp.loginResponse(acme.spMetadata, ana), 'base64').toString();
    const res = await new Browser(app).postForm(acme.acs, {
      SAMLResponse: Buffer.from(`<!DOCTYPE x [<!ENTITY a "b">]>${xml}`).toString('base64'),
    });
    expect(res.statusCode).toBe(400);
  });

  it('un login en curso se usa una sola vez y solo en el navegador que lo inició', async () => {
    const victim = new Browser(app);
    const start = await victim.get(`/saml/t/acme/login?idp=${acme.idpId}`);
    const form = await acme.answer(String(start.headers.location), ana);
    // Sin la cookie, una respuesta a una solicitud no se acepta.
    expect((await new Browser(app).postForm(acme.acs, form)).statusCode).toBe(400);
    const flow = victim.cookies.get('saml_flow')!;
    expect((await victim.postForm(acme.acs, form)).statusCode).toBe(302);
    victim.cookies.set('saml_flow', flow);
    expect((await victim.postForm(acme.acs, form)).statusCode).toBe(400);
  });

  it('cuenta un login una sola vez en el uso facturable', async () => {
    const company = await Company.create(app, 'Contada');
    await company.login(new Browser(app), ana);
    const usage = await admin(app, 'GET', `/tenants/${company.id}/usage`);
    expect(usage.json().authentications).toBe(1);
  });

  it('entrega un identificador de sesión nuevo al autenticar', async () => {
    const browser = new Browser(app);
    await browser.send({ method: 'POST', url: '/admin/login', payload: { key: ADMIN_KEY } });
    const before = browser.cookies.get('sessionId')!;
    await acme.login(browser, ana);
    expect(browser.cookies.get('sessionId')).not.toBe(before);
    browser.cookies.set('sessionId', before);
    // Quien conociera el identificador anterior no obtiene la identidad nueva.
    expect((await browser.get('/saml/status')).json().authenticated).toBe(false);
  });

  it('deshabilitar la empresa cierra la entrada por cualquier ruta y las sesiones abiertas', async () => {
    const company = await Company.create(app, 'Morosa');
    const browser = new Browser(app);
    await company.login(browser, ana);
    await admin(app, 'PATCH', `/tenants/${company.id}`, { enabled: false });
    const form = { SAMLResponse: await company.idp.loginResponse(company.spMetadata, ana) };
    expect((await browser.get('/saml/status')).json().authenticated).toBe(false);
    expect((await new Browser(app).postForm(company.acs, form)).statusCode).toBe(403);
    expect((await new Browser(app).postForm('/saml/acs', form)).statusCode).toBe(400);
  });

  it('borrar la empresa borra su IdP y cierra las sesiones abiertas', async () => {
    const company = await Company.create(app, 'Borrada');
    const browser = new Browser(app);
    await company.login(browser, ana);
    expect((await admin(app, 'DELETE', `/tenants/${company.id}`)).statusCode).toBe(204);
    expect((await browser.get('/saml/status')).json().authenticated).toBe(false);
    const form = { SAMLResponse: await company.idp.loginResponse(company.spMetadata, ana) };
    expect((await new Browser(app).postForm(company.acs, form)).statusCode).toBe(404);
    expect((await new Browser(app).postForm('/saml/acs', form)).statusCode).toBe(400);
  });
});
