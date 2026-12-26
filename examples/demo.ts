// Demo completa en una sola máquina: npm run demo
//
//   http://localhost:3000   gateway (este proyecto)
//   http://127.0.0.1:4000   IdP de mentira (papel de Okta o Entra ID)
//   http://localhost:5000   aplicación cliente, con la librería openid-client
//
// La aplicación no sabe nada de SAML: solo habla OpenID Connect. El IdP usa
// 127.0.0.1 a propósito: para el navegador es otro sitio, como en la realidad.

import { randomBytes } from 'crypto';
import { fileURLToPath } from 'url';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import cookie from '@fastify/cookie';
import * as oidc from 'openid-client';
import { MockIdP, MockUser, selfSignedPair } from './mock-idp';

const GATEWAY = 'http://localhost:3000';
const IDP = 'http://127.0.0.1:4000';
const APP = 'http://localhost:5000';
const ADMIN_KEY = process.env.ADMIN_API_KEY || randomBytes(24).toString('base64url');

const PEOPLE: MockUser[] = [
  { email: 'ana@acme.example', firstName: 'Ana', lastName: 'Ruiz', groups: ['ventas', 'mexico'] },
  { email: 'luis@acme.example', firstName: 'Luis', lastName: 'Mora', groups: ['soporte'] },
];

const escapeHtml = (value: unknown) =>
  String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const page = (title: string, body: string) =>
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:1.05rem/1.6 system-ui;max-width:38rem;margin:3rem auto;padding:0 1rem}td,th{text-align:left;padding:.3rem 1rem .3rem 0;vertical-align:top;overflow-wrap:anywhere}</style><h1>${title}</h1>${body}</html>`;

// --- 1. Gateway --------------------------------------------------------------

async function startGateway() {
  const pair = selfSignedPair(fileURLToPath(new URL('./.tmp/', import.meta.url)), 'demo-sp');
  Object.assign(process.env, {
    ADMIN_API_KEY: ADMIN_KEY,
    SAML_SP_ENTITY_ID: GATEWAY,
    SAML_SP_ACS_URL: `${GATEWAY}/saml/acs`,
    SAML_SP_SLO_URL: `${GATEWAY}/saml/slo`,
    SAML_SP_CERT: pair.cert,
    SAML_SP_KEY: pair.key,
    HTTPS_ONLY: 'false',
    LOG_LEVEL: process.env.LOG_LEVEL || 'warn',
  });
  const { buildApp } = await import('../src/main');
  const gateway = await buildApp();
  await gateway.listen({ port: 3000, host: 'localhost' });
  return gateway;
}

async function adminApi<T>(path: string, body: object): Promise<T> {
  const response = await fetch(`${GATEWAY}/admin${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${path}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

// --- 2. IdP de mentira -------------------------------------------------------

async function startIdP(idp: MockIdP, spMetadataUrl: string) {
  const server = Fastify();
  await server.register(formbody);
  const spMetadata = async () => (await fetch(spMetadataUrl)).text();

  server.get('/sso', async (request, reply) => {
    const { SAMLRequest, RelayState } = request.query as Record<string, string>;
    const requestId = await idp.readLoginRequest(await spMetadata(), { SAMLRequest });
    const buttons = PEOPLE.map(
      (person, index) =>
        `<p><button name="person" value="${index}">Entrar como ${person.firstName} ${person.lastName}</button></p>`
    ).join('');
    return reply.type('text/html').send(
      page('IdP de Acme (demo)', `<form method="post" action="/sso"><input type="hidden" name="requestId" value="${escapeHtml(requestId)}"><input type="hidden" name="relayState" value="${escapeHtml(RelayState)}">${buttons}</form>`)
    );
  });

  server.post('/sso', async (request, reply) => {
    const { person, requestId, relayState } = request.body as Record<string, string>;
    const metadata = await spMetadata();
    const response = await idp.loginResponse(metadata, PEOPLE[Number(person)], requestId);
    const acs = /AssertionConsumerService[^>]*Location="([^"]+)"/.exec(metadata)![1];
    return reply.type('text/html').send(
      page('Regresando a la aplicación', `<form method="post" action="${acs}"><input type="hidden" name="SAMLResponse" value="${response}"><input type="hidden" name="RelayState" value="${escapeHtml(relayState)}"><button>Continuar</button></form><script>document.forms[0].submit()</script>`)
    );
  });

  server.get('/slo', async (request, reply) => {
    if (!(request.query as Record<string, string>).SAMLRequest) {
      return reply.type('text/html').send(page('Sesión cerrada', '<p>El gateway cerró la sesión.</p>'));
    }
    const rawQuery = request.url.slice(request.url.indexOf('?') + 1);
    return reply.redirect(await idp.answerLogoutRequest(await spMetadata(), rawQuery));
  });

  await server.listen({ port: 4000, host: '127.0.0.1' });
  return server;
}

// --- 3. Aplicación cliente ---------------------------------------------------

interface AppSession {
  verifier?: string;
  state?: string;
  nonce?: string;
  idToken?: string;
  claims?: Record<string, unknown>;
}

async function startApp(clientId: string, clientSecret: string) {
  // allowInsecureRequests solo se necesita porque la demo local no usa HTTPS.
  const config = await oidc.discovery(new URL(`${GATEWAY}/oidc`), clientId, clientSecret, undefined, {
    execute: [oidc.allowInsecureRequests],
  });
  const sessions = new Map<string, AppSession>();
  const server = Fastify();
  await server.register(cookie);

  server.get('/', async (request, reply) => {
    const session = sessions.get(request.cookies.demo ?? '');
    if (!session?.claims) {
      return reply.type('text/html').send(page('Aplicación de ejemplo', '<p>No has entrado.</p><p><a href="/login">Entrar con mi empresa</a></p>'));
    }
    const rows = Object.entries(session.claims)
      .map(([name, value]) => `<tr><th>${escapeHtml(name)}</th><td>${escapeHtml(value)}</td></tr>`)
      .join('');
    return reply.type('text/html').send(page(`Hola, ${escapeHtml(session.claims.given_name)}`, `<table>${rows}</table><p><a href="/logout">Salir</a></p>`));
  });

  server.get('/login', async (_request, reply) => {
    const session: AppSession = {
      verifier: oidc.randomPKCECodeVerifier(),
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
    };
    const id = randomBytes(16).toString('hex');
    sessions.set(id, session);
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: `${APP}/callback`,
      scope: 'openid email profile groups',
      code_challenge: await oidc.calculatePKCECodeChallenge(session.verifier!),
      code_challenge_method: 'S256',
      state: session.state!,
      nonce: session.nonce!,
    });
    return reply.setCookie('demo', id, { path: '/', httpOnly: true, sameSite: 'lax' }).redirect(url.href);
  });

  server.get('/callback', async (request, reply) => {
    const session = sessions.get(request.cookies.demo ?? '');
    if (!session) {
      return reply.redirect('/');
    }
    // La librería comprueba firma, emisor, audiencia, state, nonce y PKCE.
    const tokens = await oidc.authorizationCodeGrant(config, new URL(request.url, APP), {
      pkceCodeVerifier: session.verifier,
      expectedState: session.state,
      expectedNonce: session.nonce,
    });
    const claims = tokens.claims()!;
    session.idToken = tokens.id_token;
    session.claims = { ...(await oidc.fetchUserInfo(config, tokens.access_token, claims.sub)) };
    return reply.redirect('/');
  });

  server.get('/logout', async (request, reply) => {
    const id = request.cookies.demo ?? '';
    const idToken = sessions.get(id)?.idToken;
    sessions.delete(id);
    if (!idToken) {
      return reply.redirect('/');
    }
    return reply.redirect(
      oidc.buildEndSessionUrl(config, { id_token_hint: idToken, post_logout_redirect_uri: `${APP}/` }).href
    );
  });

  await server.listen({ port: 5000, host: 'localhost' });
  return server;
}

// --- Arranque ----------------------------------------------------------------

export async function startDemo() {
  const gateway = await startGateway();
  const idp = new MockIdP(IDP, selfSignedPair(fileURLToPath(new URL('./.tmp/', import.meta.url)), 'demo-idp'));

  // Lo mismo que haría un administrador en la consola: empresa, IdP y aplicación.
  const suffix = randomBytes(3).toString('hex');
  const tenant = await adminApi<{ id: string; slug: string }>('/tenants', { name: `Acme ${suffix}` });
  await adminApi(`/tenants/${tenant.id}/idps`, {
    id: `acme-${suffix}`,
    name: 'IdP de Acme',
    metadataXml: idp.metadata,
  });
  const client = await adminApi<{ id: string; clientSecret: string }>(`/tenants/${tenant.id}/clients`, {
    name: 'Aplicación de ejemplo',
    redirectUris: [`${APP}/callback`],
    postLogoutRedirectUris: [`${APP}/`],
  });

  const idpServer = await startIdP(idp, `${GATEWAY}/saml/t/${tenant.slug}/metadata`);
  const appServer = await startApp(client.id, client.clientSecret);
  return {
    idp,
    tenant,
    close: () => Promise.all([appServer.close(), idpServer.close(), gateway.close()]),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await startDemo();
  console.log(`\nDemo lista. Abre ${APP}\nConsola: ${GATEWAY}/admin/console  clave: ${ADMIN_KEY}\n`);
}
