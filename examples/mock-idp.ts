// Proveedor de identidad de mentira: hace el papel de Okta o Entra ID en la
// demo y en las pruebas. No sirve para otra cosa: no pide contraseña.

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import samlify from 'samlify';

const { IdentityProvider, ServiceProvider, Constants, SamlLib } = samlify;

export interface MockUser {
  email: string;
  firstName?: string;
  lastName?: string;
  groups?: string[];
}

// Cambios deliberados a una respuesta, para probar que el gateway los rechaza.
export interface ResponseOverrides {
  audience?: string;
  recipient?: string;
  notOnOrAfter?: Date;
  issuer?: string;
}

/** Par de clave y certificado autofirmado, reutilizado entre ejecuciones. */
export function selfSignedPair(dir: string, name: string): { key: string; cert: string } {
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.crt`);
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    const result = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
        '-keyout', keyPath, '-out', certPath, '-subj', `/CN=${name}`],
      { encoding: 'utf-8' }
    );
    if (result.status !== 0) {
      throw new Error(`openssl no pudo crear el certificado: ${result.stderr}`);
    }
  }
  return { key: readFileSync(keyPath, 'utf-8'), cert: readFileSync(certPath, 'utf-8') };
}

const attribute = (name: string, values: string[]) =>
  values.length === 0
    ? ''
    : `<saml:Attribute Name="${name}">${values
        .map((value) => `<saml:AttributeValue>${value}</saml:AttributeValue>`)
        .join('')}</saml:Attribute>`;

export class MockIdP {
  readonly metadata: string;
  private readonly idp;

  constructor(baseUrl: string, pair: { key: string; cert: string }) {
    const redirect = Constants.namespace.binding.redirect;
    this.idp = IdentityProvider({
      entityID: `${baseUrl}/metadata`,
      privateKey: pair.key,
      signingCert: pair.cert,
      requestSignatureAlgorithm: Constants.algorithms.signature.RSA_SHA256,
      nameIDFormat: ['urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'],
      singleSignOnService: [{ Binding: redirect, Location: `${baseUrl}/sso` }],
      singleLogoutService: [{ Binding: redirect, Location: `${baseUrl}/slo` }],
      wantLogoutRequestSigned: true,
    });
    this.metadata = this.idp.getMetadata();
  }

  /** Respuesta SAML firmada, en base64, dirigida al SP de esa metadata. */
  async loginResponse(
    spMetadata: string,
    user: MockUser,
    inResponseTo?: string,
    overrides: ResponseOverrides = {}
  ): Promise<string> {
    const sp = ServiceProvider({ metadata: spMetadata });
    const acsUrl = String(sp.entityMeta.getAssertionConsumerService('post'));
    const now = new Date();
    const inFiveMinutes = new Date(now.getTime() + 5 * 60_000);
    const id = () => `_${crypto.randomUUID()}`;
    const values: Record<string, string | null> = {
      ID: id(),
      AssertionID: id(),
      IssueInstant: now.toISOString(),
      Destination: acsUrl,
      InResponseTo: inResponseTo ?? null,
      Issuer: overrides.issuer ?? this.idp.entityMeta.getEntityID(),
      StatusCode: 'urn:oasis:names:tc:SAML:2.0:status:Success',
      NameIDFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      NameID: user.email,
      SubjectRecipient: overrides.recipient ?? acsUrl,
      SubjectConfirmationDataNotOnOrAfter: inFiveMinutes.toISOString(),
      ConditionsNotBefore: new Date(now.getTime() - 60_000).toISOString(),
      ConditionsNotOnOrAfter: (overrides.notOnOrAfter ?? inFiveMinutes).toISOString(),
      Audience: overrides.audience ?? sp.entityMeta.getEntityID(),
    };
    const authn = `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="${id()}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`;
    const attributes = `<saml:AttributeStatement>${[
      attribute('email', [user.email]),
      attribute('firstName', user.firstName ? [user.firstName] : []),
      attribute('lastName', user.lastName ? [user.lastName] : []),
      attribute('groups', user.groups ?? []),
    ].join('')}</saml:AttributeStatement>`;

    const { context } = await this.idp.createLoginResponse(sp, { extract: {} }, 'post', { email: user.email }, {
      customTagReplacement: () => ({
        id: String(values.ID),
        context: SamlLib.replaceTagsByValue(
          SamlLib.defaultLoginResponseTemplate.context
            .replace('{AuthnStatement}', authn)
            .replace('{AttributeStatement}', attributes),
          values
        ),
      }),
    });
    return context;
  }

  /** Cifra la assertion de una respuesta con el certificado del SP. */
  async encrypt(spMetadata: string, response: string): Promise<string> {
    return SamlLib.encryptAssertion(
      IdentityProvider({ metadata: this.metadata, isAssertionEncrypted: true }),
      ServiceProvider({ metadata: spMetadata }),
      Buffer.from(response, 'base64').toString('utf-8')
    );
  }

  /** ID de la AuthnRequest que viene en la URL de login. */
  async readLoginRequest(spMetadata: string, query: Record<string, string>): Promise<string> {
    const sp = ServiceProvider({ metadata: spMetadata });
    const { extract } = await this.idp.parseLoginRequest(sp, 'redirect', { query });
    return String(extract.request?.id);
  }

  /** URL firmada con la que el IdP pide al gateway cerrar la sesión. */
  logoutRequestUrl(spMetadata: string, email: string): string {
    const sp = ServiceProvider({ metadata: spMetadata, wantLogoutRequestSigned: true });
    return this.idp.createLogoutRequest(sp, 'redirect', { logoutNameID: email }, '').context;
  }

  /** Respuesta a un logout que pidió el gateway. Verifica su firma. */
  async answerLogoutRequest(spMetadata: string, rawQuery: string): Promise<string> {
    const sp = ServiceProvider({ metadata: spMetadata, wantLogoutResponseSigned: true });
    const query = Object.fromEntries(new URLSearchParams(rawQuery));
    const octetString = rawQuery
      .split('&')
      .filter((pair) => !pair.startsWith('Signature='))
      .join('&');
    const parsed = await this.idp.parseLogoutRequest(sp, 'redirect', { query, octetString });
    return this.idp.createLogoutResponse(sp, { extract: parsed.extract }, 'redirect', query.RelayState ?? '').context;
  }
}
