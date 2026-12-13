// En un navegador, el POST del IdP al ACS llega desde otro sitio y sin la cookie
// de sesión (SameSite=Lax). Estas pruebas reproducen ese POST.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdirSync, readFileSync, existsSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { inflateRawSync } from 'zlib';
import type { FastifyInstance } from 'fastify';
import samlify from 'samlify';
import { buildApp } from '../../src/main';
import { InMemoryAuditLogRepository } from '../../src/infrastructure/persistence/memory/InMemoryRepositories';

const { IdentityProvider, ServiceProvider, Constants } = samlify;

const SP_ENTITY_ID = 'https://localhost:3000';
const ACS_URL = 'https://localhost:3000/auth/saml/acs';
const IDP_ENTITY_ID = 'https://cross-site-idp.test/metadata';
const IDP_SSO_URL = 'https://cross-site-idp.test/sso';
const IDP_ID = 'cross-site-idp';

const TMP = resolve(dirname(fileURLToPath(import.meta.url)), '../.tmp');
const keyPath = resolve(TMP, 'cross-site.key');
const crtPath = resolve(TMP, 'cross-site.crt');

function ensureCerts(): void {
  mkdirSync(TMP, { recursive: true });
  if (existsSync(keyPath) && existsSync(crtPath)) return;
  const r = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', crtPath, '-days', '2', '-nodes', '-subj', '/CN=cross-site-idp'],
    { encoding: 'utf-8' }
  );
  if (r.status !== 0) throw new Error(`openssl falló: ${r.stderr}`);
}

function mockIdP() {
  return IdentityProvider({
    entityID: IDP_ENTITY_ID,
    privateKey: readFileSync(keyPath, 'utf-8'),
    signingCert: readFileSync(crtPath, 'utf-8'),
    isAssertionEncrypted: false,
    requestSignatureAlgorithm: Constants.algorithms.signature.RSA_SHA256,
    singleSignOnService: [{ Binding: Constants.namespace.binding.redirect, Location: IDP_SSO_URL }],
  });
}

async function signedResponse(requestId?: string): Promise<string> {
  const sp = ServiceProvider({
    entityID: SP_ENTITY_ID,
    wantAssertionsSigned: true,
    assertionConsumerService: [{ Binding: Constants.namespace.binding.post, Location: ACS_URL }],
  });
  const info = requestId ? { extract: { request: { id: requestId } } } : null;
  const { context } = await mockIdP().createLoginResponse(sp, info, 'post', { email: 'frank@example.com' });
  return context;
}

describe('SSO iniciado por el SP con el ACS recibido desde otro sitio', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    ensureCerts();
    app = await buildApp({
      additionalIdPs: [
        {
          id: IDP_ID,
          name: 'Cross-site IdP',
          entityID: IDP_ENTITY_ID,
          singleSignOnServiceUrl: IDP_SSO_URL,
          identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
          certificatePath: '',
          certificateContent: mockIdP().getMetadata(),
          enabled: true,
        },
      ],
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function startLogin() {
    const res = await app.inject({ method: 'GET', url: `/saml/login?idp=${IDP_ID}` });
    const target = new URL(res.headers.location as string);
    const xml = inflateRawSync(Buffer.from(target.searchParams.get('SAMLRequest')!, 'base64')).toString();
    const pending = res.cookies.find((c) => c.name === 'saml_request')!;
    return {
      requestId: xml.match(/\sID="([^"]+)"/)![1],
      relayState: target.searchParams.get('RelayState') ?? '',
      pending,
    };
  }

  function postToAcs(SAMLResponse: string, relayState: string, cookies: Record<string, string> = {}) {
    return app.inject({
      method: 'POST',
      url: '/saml/acs',
      cookies,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ SAMLResponse, RelayState: relayState }).toString(),
    });
  }

  it('entrega la solicitud pendiente en una cookie que sí cruza sitios', async () => {
    const { pending } = await startLogin();
    expect(pending).toMatchObject({ httpOnly: true, secure: true, sameSite: 'None' });
  });

  it('acepta la respuesta con solo esa cookie', async () => {
    const { requestId, relayState, pending } = await startLogin();
    const res = await postToAcs(await signedResponse(requestId), relayState, { saml_request: pending.value });
    expect(res.statusCode).toBe(302);
  });

  it('rechaza la respuesta en un navegador que no inició el login', async () => {
    const { requestId, relayState } = await startLogin();
    const res = await postToAcs(await signedResponse(requestId), relayState);
    expect(res.statusCode).toBe(400);
  });

  it('rechaza una cookie alterada', async () => {
    const { requestId, relayState, pending } = await startLogin();
    const res = await postToAcs(await signedResponse(requestId), relayState, { saml_request: `x${pending.value}` });
    expect(res.statusCode).toBe(400);
  });

  it('no estorba al flujo IdP-initiated cuando queda una solicitud sin usar', async () => {
    const { pending } = await startLogin();
    const res = await postToAcs(await signedResponse(), '', { saml_request: pending.value });
    expect(res.statusCode).toBe(302);
  });

  it('anota un solo evento por inicio y por cierre de sesión', async () => {
    const save = vi.spyOn(InMemoryAuditLogRepository.prototype, 'save');
    const { requestId, relayState, pending } = await startLogin();
    const res = await postToAcs(await signedResponse(requestId), relayState, { saml_request: pending.value });
    const session = res.cookies.find((c) => c.name === 'sessionId')!;
    await app.inject({ method: 'POST', url: '/saml/slo', cookies: { sessionId: session.value } });

    expect(save.mock.calls.map(([log]) => log.eventType)).toEqual(['LOGIN_SUCCESS', 'LOGOUT']);
    save.mockRestore();
  });
});
