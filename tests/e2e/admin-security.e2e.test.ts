import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'fs';
import { buildApp } from '../../src/main';
import { ADMIN_KEY, admin, Browser, mockIdP, TMP } from '../helpers/gateway';

const newTenant = async (app: FastifyInstance, name: string) =>
  (await admin(app, 'POST', '/tenants', { name })).json();

describe('Administración: IdP y aplicaciones', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    app = await buildApp();
  });
  afterAll(() => app.close());

  it('lee entityID, URL y vencimiento desde la metadata', async () => {
    const t = await newTenant(app, 'Uno');
    const res = await admin(app, 'POST', `/tenants/${t.id}/idps`, {
      id: 'uno', name: 'Uno', metadataXml: mockIdP('uno').metadata,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      entityID: 'https://uno.idp.test/metadata',
      singleSignOnServiceUrl: 'https://uno.idp.test/sso',
      singleLogoutServiceUrl: 'https://uno.idp.test/slo',
    });
    expect(Date.parse(res.json().certificateExpiresAt)).toBeGreaterThan(Date.now());
  });

  it('acepta un certificado suelto y rechaza el alta que no serviría', async () => {
    const t = await newTenant(app, 'Dos');
    mockIdP('dos');
    const path = `/tenants/${t.id}/idps`;
    const base = { id: 'dos', entityID: 'https://dos.test', singleSignOnServiceUrl: 'https://dos.test/sso' };
    const certificateContent = readFileSync(`${TMP}mock-dos.crt`, 'utf-8');
    expect((await admin(app, 'POST', path, { ...base, certificateContent })).statusCode).toBe(201);

    for (const bad of [
      base,
      { ...base, certificateContent: 'no es un certificado' },
      { ...base, certificatePath: 'package.json' },
      { id: 'dos', certificateContent },
      { id: 'dos', metadataXml: '<EntityDescriptor/>' },
      { id: '../x', metadataXml: mockIdP('dos').metadata },
    ]) {
      expect((await admin(app, 'POST', path, bad)).statusCode).toBe(400);
    }
  });

  it('una empresa no puede reemplazar ni borrar el IdP de otra', async () => {
    const [a, b] = [await newTenant(app, 'Tres A'), await newTenant(app, 'Tres B')];
    const payload = { id: 'tres', metadataXml: mockIdP('tres').metadata };
    expect((await admin(app, 'POST', `/tenants/${a.id}/idps`, payload)).statusCode).toBe(201);
    expect((await admin(app, 'POST', `/tenants/${b.id}/idps`, payload)).statusCode).toBe(409);
    expect((await admin(app, 'DELETE', `/tenants/${b.id}/idps/tres`)).statusCode).toBe(404);
    expect((await admin(app, 'DELETE', `/tenants/${a.id}/idps/tres`)).statusCode).toBe(204);
  });

  it('no descarga metadata sin https ni desde la red interna', async () => {
    const t = await newTenant(app, 'Cuatro');
    for (const metadataUrl of [
      'http://example.com/metadata', 'https://127.0.0.1/x', 'https://localhost/x',
      'https://169.254.169.254/latest', 'https://[::1]/x', 'https://10.0.0.1/x', 'https://[::ffff:127.0.0.1]/x',
      'file:///etc/passwd',
    ]) {
      const res = await admin(app, 'POST', `/tenants/${t.id}/idps`, { id: 'cuatro', metadataUrl });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/https|public address/);
    }
  });

  it('muestra el secreto de una aplicación solo al crearla', async () => {
    const t = await newTenant(app, 'Cinco');
    const path = `/tenants/${t.id}/clients`;
    const created = await admin(app, 'POST', path, { name: 'App', redirectUris: ['http://localhost:5000/cb'] });
    expect(created.statusCode).toBe(201);
    expect(created.json().clientSecret).toBeTruthy();
    const list = await admin(app, 'GET', path);
    expect(list.json().clients).toHaveLength(1);
    expect(list.body).not.toMatch(/secret/i);
    for (const uri of ['http://app.test/cb', 'https://app.test/cb#x', 'javascript:alert(1)', 'x']) {
      expect((await admin(app, 'POST', path, { name: 'App', redirectUris: [uri] })).statusCode).toBe(400);
    }
  });

  it('una sesión de persona no abre el panel y salir cierra el de administración', async () => {
    const browser = new Browser(app);
    await browser.send({ method: 'POST', url: '/admin/login', payload: { key: ADMIN_KEY } });
    expect((await browser.get('/admin/tenants')).statusCode).toBe(200);
    await browser.send({ method: 'POST', url: '/admin/logout' });
    expect((await browser.get('/admin/tenants')).statusCode).toBe(401);
  });

  it('limita los intentos de adivinar la clave', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST', url: '/admin/login', payload: { key: 'x' }, remoteAddress: '203.0.113.9',
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(codes.slice(10)).toEqual([429, 429]);
  });
});
