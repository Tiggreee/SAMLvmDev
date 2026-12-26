import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { buildApp } from '../../src/main';
import { ADMIN_KEY, admin, BASE_URL, Browser, Company, mockIdP } from '../helpers/gateway';

const ISSUER = `${BASE_URL}/oidc`;
const CALLBACK = 'https://app.acme.test/callback';
const BYE = 'https://app.acme.test/bye';
const ana = {
  email: 'ana@acme.test', firstName: 'Ana', lastName: 'Ruiz', groups: ['ventas', 'mx'],
};

interface Client { id: string; clientSecret: string }

const newClient = async (app: FastifyInstance, tenantId: string): Promise<Client> =>
  (await admin(app, 'POST', `/tenants/${tenantId}/clients`, {
    name: 'App', redirectUris: [CALLBACK], postLogoutRedirectUris: [BYE],
  })).json();

describe('Proveedor OpenID Connect', () => {
  let app: FastifyInstance;
  let acme: Company;
  let client: Client;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    app = await buildApp();
    acme = await Company.create(app, 'Acme');
    client = await newClient(app, acme.id);
  });
  afterAll(() => app.close());

  const newRequest = (changes: Record<string, string | null> = {}) => {
    const verifier = randomBytes(32).toString('base64url');
    const params: Record<string, string | null> = {
      response_type: 'code', client_id: client.id, redirect_uri: CALLBACK,
      scope: 'openid email profile groups', state: 'st-1', nonce: 'no-1',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', ...changes,
    };
    const present = Object.entries(params).filter((e): e is [string, string] => e[1] !== null);
    return { verifier, url: `/oidc/authorize?${new URLSearchParams(present)}` };
  };

  /** Va de /authorize al código, pasando por el IdP. */
  const getCode = async (browser: Browser, changes = {}) => {
    const { verifier, url } = newRequest(changes);
    const start = await browser.get(url);
    const form = await acme.answer(String(start.headers.location), ana);
    const back = new URL(String((await browser.postForm(acme.acs, form)).headers.location));
    return { verifier, back, code: back.searchParams.get('code')! };
  };

  const exchange = (fields: Record<string, string>, as: Client = client) =>
    app.inject({
      method: 'POST',
      url: '/oidc/token',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${as.id}:${as.clientSecret}`).toString('base64')}`,
      },
      payload: new URLSearchParams({
        grant_type: 'authorization_code', redirect_uri: CALLBACK, ...fields,
      }).toString(),
    });

  const userinfo = (token: string) =>
    app.inject({ url: '/oidc/userinfo', headers: { authorization: `Bearer ${token}` } });

  it('entrega un id_token firmado con correo, nombre y grupos', async () => {
    const { verifier, back, code } = await getCode(new Browser(app));
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get('state')).toBe('st-1');
    expect(back.searchParams.get('iss')).toBe(ISSUER);

    const res = await exchange({ code, code_verifier: verifier });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const jwks = createLocalJWKSet((await app.inject('/oidc/jwks')).json());
    const { payload } = await jwtVerify(res.json().id_token, jwks, {
      issuer: ISSUER, audience: client.id, algorithms: ['RS256'],
    });
    expect(payload).toMatchObject({
      nonce: 'no-1', tenant: 'acme', email: ana.email, name: 'Ana Ruiz', groups: ana.groups,
    });
    const info = await userinfo(res.json().access_token);
    expect(info.json()).toMatchObject({ sub: payload.sub, email: ana.email, groups: ana.groups });
  });

  it('la clave pública no incluye la parte privada', async () => {
    const [key] = (await app.inject('/oidc/jwks')).json().keys;
    expect(Object.keys(key).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
  });

  it('solo entrega los datos de los permisos pedidos', async () => {
    const { verifier, code } = await getCode(new Browser(app), { scope: 'openid' });
    const { access_token } = (await exchange({ code, code_verifier: verifier })).json();
    expect(Object.keys((await userinfo(access_token)).json()).sort()).toEqual(['sub', 'tenant']);
  });

  it('un código sirve una sola vez', async () => {
    const { verifier, code } = await getCode(new Browser(app));
    const both = await Promise.all([
      exchange({ code, code_verifier: verifier }), exchange({ code, code_verifier: verifier }),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });

  it('rechaza el código con otro verificador, otro destino u otro cliente', async () => {
    const intruder = await newClient(app, acme.id);
    const attempts: [Record<string, string>, Client][] = [
      [{ code_verifier: 'x'.repeat(43) }, client],
      [{ redirect_uri: BYE }, client],
      [{}, intruder],
    ];
    for (const [change, as] of attempts) {
      const { verifier, code } = await getCode(new Browser(app));
      const res = await exchange({ code, code_verifier: verifier, ...change }, as);
      expect(res.json().error).toBe('invalid_grant');
    }
  });

  it('rechaza un secreto incorrecto con 401', async () => {
    const { verifier, code } = await getCode(new Browser(app));
    const res = await exchange({ code, code_verifier: verifier }, { ...client, clientSecret: 'no' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_client');
  });

  it('nunca redirige a un destino sin registrar', async () => {
    for (const redirect_uri of ['https://evil.test/', `${CALLBACK}/x`, `${CALLBACK}?a=1`]) {
      const res = await app.inject(newRequest({ redirect_uri }).url);
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
    }
  });

  it('exige PKCE con S256', async () => {
    for (const change of [{ code_challenge: null }, { code_challenge_method: 'plain' }]) {
      const res = await app.inject(newRequest(change).url);
      expect(new URL(String(res.headers.location)).searchParams.get('error')).toBe('invalid_request');
    }
  });

  it('con sesión abierta entra sin volver al IdP; prompt=none sin sesión avisa', async () => {
    const browser = new Browser(app);
    await getCode(browser);
    const again = await browser.get(newRequest({ prompt: 'none' }).url);
    expect(new URL(String(again.headers.location)).searchParams.get('code')).toBeTruthy();

    const stale = await browser.get(newRequest({ prompt: 'none', max_age: '0' }).url);
    expect(new URL(String(stale.headers.location)).searchParams.get('error')).toBe('login_required');

    const anonymous = await app.inject(newRequest({ prompt: 'none' }).url);
    expect(new URL(String(anonymous.headers.location)).searchParams.get('error')).toBe('login_required');
  });

  it('la sesión de una empresa no sirve para la aplicación de otra', async () => {
    const other = await Company.create(app, 'Vecina');
    const otherClient = await newClient(app, other.id);
    const browser = new Browser(app);
    await getCode(browser);
    const res = await browser.get(newRequest({ client_id: otherClient.id, prompt: 'none' }).url);
    expect(new URL(String(res.headers.location)).searchParams.get('error')).toBe('login_required');
  });

  it('deshabilitar la empresa invalida de inmediato sus tokens', async () => {
    const { verifier, code } = await getCode(new Browser(app));
    const { access_token } = (await exchange({ code, code_verifier: verifier })).json();
    await admin(app, 'PATCH', `/tenants/${acme.id}`, { enabled: false });
    expect((await userinfo(access_token)).statusCode).toBe(401);
    const blocked = await app.inject(newRequest().url);
    expect(new URL(String(blocked.headers.location)).searchParams.get('error')).toBe('access_denied');
    await admin(app, 'PATCH', `/tenants/${acme.id}`, { enabled: true });
  });

  it('logout: cierra la sesión, pasa por el IdP y vuelve a la aplicación', async () => {
    const browser = new Browser(app);
    const { verifier, code } = await getCode(browser);
    const { id_token, access_token } = (await exchange({ code, code_verifier: verifier })).json();

    const evil = new URLSearchParams({ id_token_hint: id_token, post_logout_redirect_uri: 'https://evil.test' });
    expect((await browser.get(`/oidc/logout?${evil}`)).statusCode).toBe(400);
    expect((await browser.get('/oidc/logout')).statusCode).toBe(400);

    const good = new URLSearchParams({ id_token_hint: id_token, post_logout_redirect_uri: BYE, state: 'z' });
    const res = await browser.get(`/oidc/logout?${good}`);
    const toIdP = new URL(String(res.headers.location));
    expect(toIdP.origin).toBe('https://acme.idp.test');
    expect((await userinfo(access_token)).statusCode).toBe(401);

    const answer = await acme.idp.answerLogoutRequest(acme.spMetadata, toIdP.search.slice(1));
    expect((await browser.get(answer)).headers.location).toBe(`${BYE}?state=z`);
  });

  it('con varios IdP deja elegir, y escapa los nombres', async () => {
    const company = await Company.create(app, 'Doble');
    await admin(app, 'POST', `/tenants/${company.id}/idps`, {
      id: 'doble-2', name: '<img src=x>', metadataXml: mockIdP('doble-2').metadata,
    });
    const two = await newClient(app, company.id);
    const page = await app.inject(newRequest({ client_id: two.id }).url);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('doble-idp');
    expect(page.body).not.toContain('<img');
    const chosen = await app.inject(newRequest({ client_id: two.id, idp: 'doble-2' }).url);
    expect(String(chosen.headers.location)).toContain('https://doble-2.idp.test/sso');
  });

  it('responde 4xx, no 500, a una petición mal formada', async () => {
    const body = await app.inject({
      method: 'POST', url: '/oidc/token', headers: { 'content-type': 'application/json' }, payload: '{',
    });
    expect(body.statusCode).toBe(400);
    const res = await app.inject('/oidc/authorize?client_id=a&client_id=b');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });
});
