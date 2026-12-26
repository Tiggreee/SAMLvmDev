// Proveedor OpenID Connect mínimo.
//
// Traduce el login SAML a un protocolo que cualquier aplicación entiende con
// una librería estándar. Solo implementa Authorization Code con PKCE (S256) y
// clientes confidenciales:
//   1. /oidc/authorize  valida la petición y lanza el login SAML
//   2. el ACS           emite un código de un solo uso
//   3. /oidc/token      cambia el código por un id_token firmado (RS256)

import { createHash, createPublicKey, randomBytes, timingSafeEqual, KeyObject } from 'crypto';
import { SignJWT, compactVerify, exportJWK, calculateJwkThumbprint, JWK } from 'jose';
import { IEphemeralStore } from '@domain/saml/ports/IEphemeralStore';
import { AuthorizeRequest, IOidcClientRepository, OidcClient } from '@domain/oidc/OidcTypes';
import { ITenantRepository } from '@domain/saml/repositories/ITenantRepository';
import { SessionData, Tenant } from '@shared/types/saml.types';
import { SSOAuthenticationService } from './SSOAuthenticationService';

const CODE_TTL_SECONDS = 60;
const TOKEN_TTL_SECONDS = 600;
const SCOPES = ['openid', 'email', 'profile', 'groups'];

type Params = Record<string, string | undefined>;

// Error del protocolo. Con `redirectTo` se informa a la aplicación; sin él se
// muestra aquí, porque el destino no es de fiar.
export class OidcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly redirectTo?: string
  ) {
    super(message);
  }
}

interface AuthorizationCode {
  request: AuthorizeRequest;
  sessionId: string;
}

interface AccessToken {
  sessionId: string;
  clientId: string;
  scope: string[];
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

export class OidcService {
  private readonly publicKey: KeyObject;
  private jwk?: Promise<JWK>;

  constructor(
    readonly issuer: string,
    private readonly privateKey: KeyObject,
    private readonly clients: IOidcClientRepository,
    private readonly tenants: ITenantRepository,
    private readonly store: IEphemeralStore,
    private readonly sso: SSOAuthenticationService
  ) {
    this.publicKey = createPublicKey(privateKey);
  }

  discovery(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      userinfo_endpoint: `${this.issuer}/userinfo`,
      jwks_uri: `${this.issuer}/jwks`,
      end_session_endpoint: `${this.issuer}/logout`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: SCOPES,
      claims_supported: [
        'sub', 'email', 'name', 'given_name', 'family_name', 'groups', 'roles', 'tenant',
      ],
    };
  }

  async jwks(): Promise<{ keys: JWK[] }> {
    return { keys: [await this.publicJwk()] };
  }

  // --- /authorize ----------------------------------------------------------

  async validateAuthorize(query: Params): Promise<{ request: AuthorizeRequest; tenant: Tenant }> {
    const client = query.client_id ? await this.clients.findById(query.client_id) : null;
    if (!client) {
      throw new OidcError('invalid_client', 'Unknown client_id');
    }
    // Coincidencia exacta: sin comodines ni prefijos.
    const redirectUri = query.redirect_uri;
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      throw new OidcError('invalid_request', 'redirect_uri is not registered for this client');
    }

    const fail = (code: string, message: string) =>
      new OidcError(code, message, 302, this.callbackUrl(redirectUri, {
        error: code,
        error_description: message,
        state: query.state,
      }));

    if (query.response_type !== 'code') {
      throw fail('unsupported_response_type', 'Only response_type=code is supported');
    }
    const scope = (query.scope ?? '').split(' ').filter((s) => SCOPES.includes(s));
    if (!scope.includes('openid')) {
      throw fail('invalid_scope', 'scope must include openid');
    }
    if (query.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(query.code_challenge ?? '')) {
      throw fail('invalid_request', 'PKCE with S256 is required');
    }
    const tenant = await this.tenants.findById(client.tenantId);
    if (!tenant?.enabled) {
      throw fail('access_denied', 'The organization is disabled');
    }
    return {
      tenant,
      request: {
        clientId: client.id,
        redirectUri,
        scope,
        state: query.state,
        nonce: query.nonce,
        codeChallenge: query.code_challenge!,
      },
    };
  }

  loginRequiredUrl(request: AuthorizeRequest): string {
    return this.callbackUrl(request.redirectUri, {
      error: 'login_required',
      error_description: 'The user has no active session',
      state: request.state,
    });
  }

  async issueCode(request: AuthorizeRequest, session: SessionData): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    const value: AuthorizationCode = { request, sessionId: session.id };
    await this.store.put(`code:${sha256(code)}`, value, CODE_TTL_SECONDS);
    return this.callbackUrl(request.redirectUri, { code, state: request.state });
  }

  // --- /token --------------------------------------------------------------

  async exchangeCode(body: Params, authorization?: string): Promise<Record<string, unknown>> {
    const client = await this.authenticateClient(body, authorization);
    if (body.grant_type !== 'authorization_code') {
      throw new OidcError('unsupported_grant_type', 'Only authorization_code is supported');
    }

    const stored = body.code
      ? await this.store.take<AuthorizationCode>(`code:${sha256(body.code)}`)
      : null;
    const valid =
      stored &&
      stored.request.clientId === client.id &&
      stored.request.redirectUri === body.redirect_uri &&
      stored.request.codeChallenge === sha256(body.code_verifier ?? '');
    const context = valid ? await this.activeContext(stored.sessionId, client) : null;
    if (!stored || !context) {
      throw new OidcError('invalid_grant', 'The code is invalid, expired or already used');
    }

    const { request } = stored;
    const accessToken = randomBytes(32).toString('base64url');
    const token: AccessToken = {
      sessionId: stored.sessionId,
      clientId: client.id,
      scope: request.scope,
    };
    await this.store.put(`token:${sha256(accessToken)}`, token, TOKEN_TTL_SECONDS);

    const { kid } = await this.publicJwk();
    const idToken = await new SignJWT({
      ...this.claims(context.session, context.tenant, request.scope),
      auth_time: Math.floor(context.session.createdAt.getTime() / 1000),
      ...(request.nonce ? { nonce: request.nonce } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .setIssuer(this.issuer)
      .setAudience(client.id)
      .setIssuedAt()
      .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
      .sign(this.privateKey);

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      scope: request.scope.join(' '),
      id_token: idToken,
    };
  }

  // --- /userinfo -----------------------------------------------------------

  async userInfo(authorization?: string): Promise<Record<string, unknown>> {
    const accessToken = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
    const token = accessToken
      ? await this.store.get<AccessToken>(`token:${sha256(accessToken)}`)
      : null;
    const client = token ? await this.clients.findById(token.clientId) : null;
    const context = token && client ? await this.activeContext(token.sessionId, client) : null;
    if (!token || !context) {
      throw new OidcError('invalid_token', 'The access token is invalid or expired', 401);
    }
    return this.claims(context.session, context.tenant, token.scope);
  }

  // --- /logout -------------------------------------------------------------

  // Exige un id_token emitido aquí (puede estar vencido) para que otro sitio no
  // pueda cerrar la sesión ni usar esta ruta como redirección abierta.
  async validateLogout(query: Params): Promise<{ subject: string; returnTo?: string }> {
    let claims: { sub?: string; aud?: string; iss?: string };
    try {
      const { payload } = await compactVerify(query.id_token_hint ?? '', this.publicKey, {
        algorithms: ['RS256'],
      });
      claims = JSON.parse(Buffer.from(payload).toString('utf-8'));
    } catch {
      throw new OidcError('invalid_request', 'A valid id_token_hint is required');
    }
    const client = claims.aud ? await this.clients.findById(claims.aud) : null;
    if (!client || claims.iss !== this.issuer || !claims.sub) {
      throw new OidcError('invalid_request', 'A valid id_token_hint is required');
    }
    const target = query.post_logout_redirect_uri;
    if (target && !client.postLogoutRedirectUris.includes(target)) {
      throw new OidcError('invalid_request', 'post_logout_redirect_uri is not registered');
    }
    if (!target) {
      return { subject: claims.sub };
    }
    const url = new URL(target);
    if (query.state) {
      url.searchParams.set('state', query.state);
    }
    return { subject: claims.sub, returnTo: url.toString() };
  }

  // --- Internos ------------------------------------------------------------

  private async authenticateClient(body: Params, authorization?: string): Promise<OidcClient> {
    let id = body.client_id;
    let secret = body.client_secret;
    const basic = /^Basic (\S+)$/i.exec(authorization ?? '')?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf-8');
      const at = decoded.indexOf(':');
      try {
        // RFC 6749 §2.3.1: ambos valores van codificados como formulario.
        id = decodeURIComponent(decoded.slice(0, at).replace(/\+/g, ' '));
        secret = decodeURIComponent(decoded.slice(at + 1).replace(/\+/g, ' '));
      } catch {
        id = undefined;
      }
    }
    const client = id ? await this.clients.findById(id) : null;
    const matches =
      client !== null &&
      timingSafeEqual(Buffer.from(client.secretHash), Buffer.from(hashClientSecret(secret ?? '')));
    if (!client || !matches) {
      throw new OidcError('invalid_client', 'Client authentication failed', 401);
    }
    return client;
  }

  // Un código o token solo vale mientras la sesión siga abierta, sea del mismo
  // tenant que el cliente y el tenant siga habilitado.
  private async activeContext(
    sessionId: string,
    client: OidcClient
  ): Promise<{ session: SessionData; tenant: Tenant } | null> {
    const session = await this.sso.getActiveSession(sessionId);
    const tenant = await this.tenants.findById(client.tenantId);
    return session && tenant?.enabled && session.tenantId === tenant.id
      ? { session, tenant }
      : null;
  }

  private claims(session: SessionData, tenant: Tenant, scope: string[]): Record<string, unknown> {
    const { givenName, surname, groups, roles } = session.attributes;
    const name = [givenName, surname].filter(Boolean).join(' ');
    return {
      sub: session.userId,
      tenant: tenant.slug,
      ...(scope.includes('email') ? { email: session.email } : {}),
      ...(scope.includes('profile') && name
        ? { name, given_name: givenName, family_name: surname }
        : {}),
      ...(scope.includes('groups') ? { groups, roles } : {}),
    };
  }

  private callbackUrl(redirectUri: string, params: Params): string {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...params, iss: this.issuer })) {
      if (value !== undefined) {
        url.searchParams.set(name, value);
      }
    }
    return url.toString();
  }

  private publicJwk(): Promise<JWK> {
    this.jwk ??= exportJWK(this.publicKey).then(async (jwk) => ({
      ...jwk,
      kid: await calculateJwkThumbprint(jwk),
      alg: 'RS256',
      use: 'sig',
    }));
    return this.jwk;
  }
}

// El secreto es aleatorio de 256 bits, así que un hash rápido es suficiente.
export function hashClientSecret(secret: string): string {
  return sha256(secret);
}
