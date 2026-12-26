// Adaptador SAML (samlify).
//
// No guarda estado de los IdP: cada operación recibe la configuración leída de
// la base de datos. Así un IdP dado de alta, cambiado o deshabilitado surte
// efecto de inmediato en todas las instancias y sobrevive a los reinicios.

import samlify from 'samlify';
import { DOMParser } from '@xmldom/xmldom';
import { randomUUID, X509Certificate } from 'crypto';
import { readFileSync } from 'fs';
import { deflateRawSync, inflateRawSync } from 'zlib';
import {
  IdPConfigurationException,
  InvalidSAMLResponseException,
} from '@domain/saml/exceptions/SAMLExceptions';
import { ISAMLValidator, ValidateResponseOptions } from '@domain/saml/ports/ISAMLValidator';
import { SAMLAttributes, IdPConfig, SAMLValidationResult } from '@shared/types/saml.types';

const { ServiceProvider, IdentityProvider, Constants, SamlLib } = samlify;

const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const EMAIL_NAMEID = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

// samlify exige un validador de esquema. Aquí se comprueba que el XML esté bien
// formado y que no traiga DOCTYPE (un mensaje SAML legítimo nunca lo incluye).
samlify.setSchemaValidator({
  validate: async (xml: string): Promise<string> => {
    if (/<!DOCTYPE/i.test(xml)) {
      throw new Error('DOCTYPE is not allowed in SAML messages');
    }
    const root = new DOMParser().parseFromString(xml, 'text/xml')?.documentElement;
    if (!root || root.getElementsByTagName('parsererror').length > 0) {
      throw new Error('Malformed SAML XML');
    }
    return 'SUCCESS_VALIDATE_XML';
  },
});

export interface SAMLAdapterOptions {
  spEntityId: string;
  cert?: string;
  key?: string;
  clockSkewSeconds?: number;
  encryptAssertions?: boolean;
  signAuthnRequests?: boolean;
}

export interface SPEndpoints {
  acsUrl: string;
  sloUrl: string;
}

export interface IdPDetails {
  entityID: string;
  singleSignOnServiceUrl: string;
  singleLogoutServiceUrl?: string;
  certificateExpiresAt: Date;
}

// Nombres de atributo que se prueban, en orden, cuando el IdP no tiene un mapeo
// propio o el mapeo no encontró nada.
const WS_CLAIMS = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims';
const MS_CLAIMS = 'http://schemas.microsoft.com/ws/2008/06/identity/claims';
const DEFAULT_ATTRIBUTES: Record<string, string[]> = {
  email: [`${WS_CLAIMS}/emailaddress`, 'email', 'mail'],
  givenName: [`${WS_CLAIMS}/givenname`, 'firstName', 'givenName'],
  surname: [`${WS_CLAIMS}/surname`, 'lastName', 'sn'],
  groups: ['http://schemas.xmlsoap.org/claims/Group', `${MS_CLAIMS}/groups`, 'groups'],
  roles: [`${WS_CLAIMS}/role`, `${MS_CLAIMS}/role`, 'roles'],
};

// samlify no publica tipos para sus instancias ni para el resultado de extraer
// una respuesta; se tratan como opacos dentro de este archivo.
/* eslint-disable @typescript-eslint/no-explicit-any */
export class SAMLAdapter implements ISAMLValidator {
  private readonly clockSkewMs: number;

  constructor(private readonly options: SAMLAdapterOptions) {
    this.clockSkewMs = (options.clockSkewSeconds ?? 60) * 1000;
  }

  // --- Login ---------------------------------------------------------------

  createLoginRequest(
    idpConfig: IdPConfig,
    endpoints: SPEndpoints
  ): { redirectUrl: string; relayState: string; requestId: string } {
    const idp = this.buildIdentityProvider(idpConfig);
    // El IdP puede exigir solicitudes firmadas en su metadata.
    const sign = this.options.signAuthnRequests || idp.entityMeta.isWantAuthnRequestsSigned();
    if (sign) {
      this.requireKey();
      idp.entityMeta.isWantAuthnRequestsSigned = () => true;
    }
    const sp = this.buildServiceProvider(endpoints, sign);
    const relayState = randomUUID();
    const { id, context } = sp.createLoginRequest(idp, 'redirect', { relayState });
    return {
      // Reescribir la solicitud invalidaría la firma, así que solo se ajusta
      // cuando va sin firmar.
      redirectUrl: sign ? context : this.enableNameIdAllowCreate(context),
      relayState,
      requestId: id,
    };
  }

  async validateResponse(
    encodedSAMLResponse: string,
    idpConfig: IdPConfig,
    { acsUrl, expectedRequestId }: ValidateResponseOptions
  ): Promise<SAMLValidationResult> {
    try {
      const sp = this.buildServiceProvider({ acsUrl, sloUrl: acsUrl }, false);
      const idp = this.buildIdentityProvider(idpConfig);
      const { extract, samlContent } = await sp.parseLoginResponse(idp, 'post', {
        body: { SAMLResponse: encodedSAMLResponse },
      });

      const errors: string[] = [];
      if (extract.issuer !== idpConfig.entityID) {
        errors.push(`Invalid issuer: expected ${idpConfig.entityID}, got ${extract.issuer}`);
      }

      const audiences = toArray(extract.audience);
      if (!audiences.includes(this.options.spEntityId)) {
        errors.push(
          `Invalid audience: expected ${this.options.spEntityId}, got ${audiences.join(', ')}`
        );
      }

      // samlify ya rechazó una assertion fuera de su ventana de validez (con la
      // tolerancia de reloj configurada), pero acepta que no declare ninguna.
      const notOnOrAfter = Date.parse(extract.conditions?.notOnOrAfter ?? '');
      if (!Number.isFinite(notOnOrAfter)) {
        errors.push('Assertion expiration is required');
      }

      // Si el IdP cifró después de firmar, samlify devuelve el XML aún cifrado.
      const xml = samlContent.includes('EncryptedAssertion')
        ? (await SamlLib.decryptAssertion(sp, samlContent))[0]
        : samlContent;
      const assertions = new DOMParser()
        .parseFromString(xml, 'text/xml')
        .getElementsByTagNameNS(ASSERTION_NS, 'Assertion');
      const assertion = assertions.length === 1 ? assertions[0] : null;
      const assertionId = assertion?.getAttribute('ID') || null;
      if (!assertion || !assertionId) {
        errors.push('SAML assertion ID is missing or ambiguous');
      } else {
        errors.push(...this.checkSubjectConfirmation(assertion, extract, acsUrl, expectedRequestId));
      }

      if (!extract.nameID) {
        errors.push('NameID is required');
      }
      if (errors.length > 0) {
        return { isValid: false, errors, warnings: [] };
      }

      return {
        isValid: true,
        errors: [],
        warnings: [],
        attributes: this.mapAttributes(extract, idpConfig),
        sessionIndex: toArray(extract.sessionIndex?.sessionIndex)[0],
        assertionId: assertionId!,
        assertionExpiresAt: new Date(notOnOrAfter + this.clockSkewMs),
      };
    } catch (error) {
      return {
        isValid: false,
        errors: [`SAML validation failed: ${describe(error)}`],
        warnings: [],
      };
    }
  }

  // Comprueba que la assertion se emitió para este ACS y, si hubo una solicitud
  // previa, que responde justamente a esa solicitud.
  private checkSubjectConfirmation(
    assertion: Element,
    extract: any,
    acsUrl: string,
    expectedRequestId?: string
  ): string[] {
    const errors: string[] = [];
    const data = Array.from(
      assertion.getElementsByTagNameNS(ASSERTION_NS, 'SubjectConfirmationData')
    );
    if (!data.some((node) => node.getAttribute('Recipient') === acsUrl)) {
      errors.push(`Invalid recipient: the assertion was not issued for ${acsUrl}`);
    }

    const signedRequestIds = data.map((node) => node.getAttribute('InResponseTo'));
    const responseRequestId = extract.response?.inResponseTo || '';
    if (expectedRequestId) {
      if (responseRequestId !== expectedRequestId || !signedRequestIds.includes(expectedRequestId)) {
        errors.push('SAML response does not match the initiated request');
      }
    } else if (responseRequestId || signedRequestIds.some(Boolean)) {
      errors.push('Unexpected InResponseTo in unsolicited SAML response');
    }
    return errors;
  }

  // Encuentra el IdP emisor entre los permitidos. Solo sirve para enrutar: la
  // firma se verifica después con el certificado del IdP elegido.
  findIdPByIssuer(encodedSAMLResponse: string, candidates: IdPConfig[]): IdPConfig | null {
    try {
      const xml = Buffer.from(encodedSAMLResponse, 'base64').toString('utf-8');
      const issuer = new DOMParser()
        .parseFromString(xml, 'text/xml')
        ?.getElementsByTagNameNS(ASSERTION_NS, 'Issuer')[0]
        ?.textContent?.trim();
      return candidates.find((config) => config.entityID === issuer) ?? null;
    } catch {
      return null;
    }
  }

  // --- Logout --------------------------------------------------------------

  // URL para cerrar también la sesión del IdP. Null si el IdP no publica un
  // endpoint de logout o si el SP no tiene clave para firmar la solicitud.
  createLogoutRequest(
    idpConfig: IdPConfig,
    endpoints: SPEndpoints,
    subject: { nameID: string; sessionIndex?: string },
    relayState: string
  ): string | null {
    const idp = this.buildIdentityProvider(idpConfig);
    if (!this.options.key || !logoutUrl(idp.entityMeta)) {
      return null;
    }
    const sp = this.buildServiceProvider(endpoints, false);
    return sp.createLogoutRequest(
      idp,
      'redirect',
      { logoutNameID: subject.nameID, sessionIndex: subject.sessionIndex ?? '' },
      relayState
    ).context;
  }

  // Valida una LogoutRequest firmada del IdP (binding HTTP-Redirect) y prepara
  // la respuesta. `rawQuery` va sin decodificar: la firma cubre los bytes tal
  // como llegaron en la URL.
  async readLogoutRequest(
    idpConfig: IdPConfig,
    endpoints: SPEndpoints,
    rawQuery: string
  ): Promise<{ nameID: string; responseUrl: string | null }> {
    const raw = new Map(
      rawQuery.split('&').map((pair) => {
        const at = pair.indexOf('=');
        return [pair.slice(0, at), pair.slice(at + 1)] as [string, string];
      })
    );
    const octetString = ['SAMLRequest', 'RelayState', 'SigAlg']
      .filter((name) => raw.has(name))
      .map((name) => `${name}=${raw.get(name)}`)
      .join('&');
    const query = Object.fromEntries(new URLSearchParams(rawQuery));

    const idp = this.buildIdentityProvider(idpConfig);
    const sp = this.buildServiceProvider(endpoints, false);
    const parsed = await sp.parseLogoutRequest(idp, 'redirect', { query, octetString });
    const { issuer, nameID, request } = parsed.extract;

    if (issuer !== idpConfig.entityID || !nameID) {
      throw new InvalidSAMLResponseException('Logout request has an invalid issuer or subject');
    }
    if (request?.destination && request.destination !== endpoints.sloUrl) {
      throw new InvalidSAMLResponseException('Logout request was issued for another endpoint');
    }
    const issuedAt = Date.parse(request?.issueInstant ?? '');
    if (!(Math.abs(Date.now() - issuedAt) <= 5 * 60_000 + this.clockSkewMs)) {
      throw new InvalidSAMLResponseException('Logout request is too old');
    }

    const canRespond = this.options.key && logoutUrl(idp.entityMeta);
    return {
      nameID,
      responseUrl: canRespond
        ? sp.createLogoutResponse(idp, parsed, 'redirect', query.RelayState ?? '').context
        : null,
    };
  }

  // --- Metadata y configuración --------------------------------------------

  generateMetadata(endpoints: SPEndpoints): string {
    return this.buildServiceProvider(
      endpoints,
      Boolean(this.options.signAuthnRequests)
    ).getMetadata();
  }

  // Lee el material del IdP (metadata XML o certificado) y devuelve sus datos.
  // Lanza si no se puede usar, para rechazar el alta en vez de fallar en el
  // primer login.
  inspectIdP(idpConfig: IdPConfig): IdPDetails {
    const { entityMeta } = this.buildIdentityProvider(idpConfig);
    const certificates = toArray<string>(entityMeta.getX509Certificate('signing'));
    if (certificates.length === 0) {
      throw new IdPConfigurationException('IdP metadata has no signing certificate');
    }
    let expirations: number[];
    try {
      expirations = certificates.map((cert) =>
        Date.parse(new X509Certificate(Buffer.from(cert, 'base64')).validTo)
      );
    } catch {
      throw new IdPConfigurationException('IdP signing certificate is not a valid X.509 certificate');
    }

    const ssoUrl = entityMeta.getSingleSignOnService('redirect');
    if (typeof ssoUrl !== 'string') {
      throw new IdPConfigurationException('IdP must publish an HTTP-Redirect SSO endpoint');
    }
    const sloUrl = logoutUrl(entityMeta);
    return {
      entityID: entityMeta.getEntityID(),
      singleSignOnServiceUrl: ssoUrl,
      ...(sloUrl ? { singleLogoutServiceUrl: sloUrl } : {}),
      // Durante una rotación hay varios certificados: cuenta el que dura más.
      certificateExpiresAt: new Date(Math.max(...expirations)),
    };
  }

  private buildServiceProvider(endpoints: SPEndpoints, signAuthnRequests: boolean): any {
    const { key, encryptAssertions } = this.options;
    return ServiceProvider({
      metadata: this.serviceProviderXml(endpoints, signAuthnRequests),
      privateKey: key,
      ...(encryptAssertions ? { encPrivateKey: key } : {}),
      requestSignatureAlgorithm: Constants.algorithms.signature.RSA_SHA256,
      nameIDFormat: [EMAIL_NAMEID],
      wantLogoutRequestSigned: true,
      clockDrifts: [-this.clockSkewMs, this.clockSkewMs],
    } as any);
  }

  private serviceProviderXml(endpoints: SPEndpoints, signAuthnRequests: boolean): string {
    const cert = (this.options.cert ?? '').replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, '');
    const keyDescriptor = (use: string) =>
      `<KeyDescriptor use="${use}"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${cert}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>`;
    return [
      `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(this.options.spEntityId)}">`,
      `<SPSSODescriptor AuthnRequestsSigned="${signAuthnRequests}" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`,
      keyDescriptor('signing'),
      this.options.encryptAssertions ? keyDescriptor('encryption') : '',
      `<SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${escapeXml(endpoints.sloUrl)}"/>`,
      `<NameIDFormat>${EMAIL_NAMEID}</NameIDFormat>`,
      `<AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escapeXml(endpoints.acsUrl)}" index="0" isDefault="true"/>`,
      `</SPSSODescriptor></EntityDescriptor>`,
    ].join('');
  }

  // Un IdP entrega su metadata XML completo, o su certificado de firma junto
  // con entityID y URL de SSO. Se aceptan ambos.
  private buildIdentityProvider(idpConfig: IdPConfig): any {
    const material = this.loadIdPMaterial(idpConfig).trim();
    const common = {
      isAssertionEncrypted: Boolean(this.options.encryptAssertions),
      // Los mensajes de logout que enviamos al IdP van firmados.
      wantLogoutRequestSigned: true,
      wantLogoutResponseSigned: true,
    };
    if (material.includes('EntityDescriptor')) {
      return IdentityProvider({ metadata: material, ...common });
    }
    if (!idpConfig.entityID || !idpConfig.singleSignOnServiceUrl) {
      throw new IdPConfigurationException(
        'An IdP configured with a certificate requires entityID and singleSignOnServiceUrl'
      );
    }

    // Varios certificados PEM seguidos permiten rotar sin interrupción.
    const certificates = material.match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
    ) ?? [material];
    const endpoint = (binding: 'redirect' | 'post', url: string) => ({
      Binding: Constants.namespace.binding[binding],
      Location: url,
    });
    return IdentityProvider({
      entityID: idpConfig.entityID,
      signingCert: certificates,
      singleSignOnService: [
        endpoint('redirect', idpConfig.singleSignOnServiceUrl),
        endpoint('post', idpConfig.singleSignOnServiceUrl),
      ],
      ...(idpConfig.singleLogoutServiceUrl
        ? { singleLogoutService: [endpoint('redirect', idpConfig.singleLogoutServiceUrl)] }
        : {}),
      nameIDFormat: [idpConfig.identifierFormat || EMAIL_NAMEID],
      ...common,
    });
  }

  private loadIdPMaterial(idpConfig: IdPConfig): string {
    if (idpConfig.certificateContent) {
      return idpConfig.certificateContent;
    }
    try {
      return readFileSync(idpConfig.certificatePath, 'utf-8');
    } catch {
      throw new IdPConfigurationException(`No certificate or metadata available for ${idpConfig.id}`);
    }
  }

  private requireKey(): void {
    if (!this.options.key) {
      throw new IdPConfigurationException('Signed requests need the SP private key');
    }
  }

  private mapAttributes(extract: any, idpConfig: IdPConfig): SAMLAttributes {
    const received: Record<string, string | string[]> = extract.attributes ?? {};
    const read = (field: string): string[] => {
      const custom = idpConfig.attributeMapping?.[field];
      const names = [...(custom ? [custom] : []), ...DEFAULT_ATTRIBUTES[field]];
      const match = names.find((name) => toArray(received[name]).length > 0);
      return match ? toArray(received[match]) : [];
    };
    return {
      nameID: extract.nameID,
      email: read('email')[0] ?? extract.nameID,
      givenName: read('givenName')[0],
      surname: read('surname')[0],
      groups: read('groups'),
      roles: read('roles'),
    };
  }

  private enableNameIdAllowCreate(redirectUrl: string): string {
    const url = new URL(redirectUrl);
    const samlRequest = url.searchParams.get('SAMLRequest');
    if (!samlRequest) {
      return redirectUrl;
    }
    const xml = inflateRawSync(Buffer.from(samlRequest, 'base64')).toString('utf-8');
    const updated = xml.replace('AllowCreate="false"', 'AllowCreate="true"');
    url.searchParams.set('SAMLRequest', deflateRawSync(Buffer.from(updated)).toString('base64'));
    return url.toString();
  }
}

// samlify lanza una excepción si la metadata no declara ningún logout.
function logoutUrl(entityMeta: any): string | undefined {
  const url = entityMeta.getSingleLogoutService()
    ? entityMeta.getSingleLogoutService('redirect')
    : undefined;
  return typeof url === 'string' ? url : undefined;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

function toArray<T = string>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined || value === '') {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
