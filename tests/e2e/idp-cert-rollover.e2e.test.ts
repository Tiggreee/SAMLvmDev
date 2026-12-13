import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdirSync, readFileSync, existsSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import samlify from 'samlify';
import { SAMLAdapter } from '../../src/infrastructure/saml/SAMLAdapter';

const { IdentityProvider, ServiceProvider, Constants } = samlify;

const SP_ENTITY_ID = 'https://localhost:3000';
const ACS_URL = 'https://localhost:3000/saml/acs';
const IDP_ENTITY_ID = 'https://rotating-idp.test/metadata';
const IDP_SSO_URL = 'https://rotating-idp.test/sso';

const TMP = resolve(dirname(fileURLToPath(import.meta.url)), '../.tmp');

function keyPair(name: string): { key: string; crt: string } {
  mkdirSync(TMP, { recursive: true });
  const key = resolve(TMP, `${name}.key`);
  const crt = resolve(TMP, `${name}.crt`);
  if (!existsSync(key) || !existsSync(crt)) {
    const r = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', crt, '-days', '2', '-nodes', '-subj', `/CN=${name}`],
      { encoding: 'utf-8' }
    );
    if (r.status !== 0) throw new Error(`openssl falló: ${r.stderr}`);
  }
  return { key: readFileSync(key, 'utf-8'), crt: readFileSync(crt, 'utf-8') };
}

async function signedBy(pair: { key: string; crt: string }): Promise<string> {
  const idp = IdentityProvider({
    entityID: IDP_ENTITY_ID,
    privateKey: pair.key,
    signingCert: pair.crt,
    isAssertionEncrypted: false,
    requestSignatureAlgorithm: Constants.algorithms.signature.RSA_SHA256,
    singleSignOnService: [{ Binding: Constants.namespace.binding.redirect, Location: IDP_SSO_URL }],
  });
  const sp = ServiceProvider({
    entityID: SP_ENTITY_ID,
    wantAssertionsSigned: true,
    assertionConsumerService: [{ Binding: Constants.namespace.binding.post, Location: ACS_URL }],
  });
  const { context } = await idp.createLoginResponse(sp, null, 'post', { email: 'dana@example.com' });
  return context;
}

async function accepts(certificates: string, response: string): Promise<boolean> {
  const adapter = new SAMLAdapter(SP_ENTITY_ID, ACS_URL);
  adapter.registerIdP({
    id: 'rotating-idp',
    name: 'Rotating IdP',
    entityID: IDP_ENTITY_ID,
    singleSignOnServiceUrl: IDP_SSO_URL,
    identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    certificatePath: '',
    certificateContent: certificates,
    enabled: true,
  });
  const result = await adapter.validateResponse(response, '', 'rotating-idp');
  return result.isValid;
}

describe('rotación del certificado de firma del IdP', () => {
  let current: { key: string; crt: string };
  let next: { key: string; crt: string };
  let stranger: { key: string; crt: string };

  beforeAll(() => {
    current = keyPair('rollover-current');
    next = keyPair('rollover-next');
    stranger = keyPair('rollover-stranger');
  });

  it('acepta el vigente y el siguiente mientras ambos están configurados', async () => {
    const bundle = `${current.crt}\n${next.crt}`;
    expect(await accepts(bundle, await signedBy(current))).toBe(true);
    expect(await accepts(bundle, await signedBy(next))).toBe(true);
  });

  it('rechaza una firma con un certificado que no está en la lista', async () => {
    expect(await accepts(`${current.crt}\n${next.crt}`, await signedBy(stranger))).toBe(false);
  });

  it('deja de aceptar el anterior cuando se retira del archivo', async () => {
    expect(await accepts(next.crt, await signedBy(current))).toBe(false);
    expect(await accepts(next.crt, await signedBy(next))).toBe(true);
  });
});
