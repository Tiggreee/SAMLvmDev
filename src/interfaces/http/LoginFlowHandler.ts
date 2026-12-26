// Parte HTTP común del login: cookie de flujo, sesión y redirección. La usan
// las rutas globales, las de cada tenant y OIDC.

import { FastifyReply, FastifyRequest } from 'fastify';
import {
  LOGIN_FLOW_TTL_SECONDS,
  SSOAuthenticationService,
  TenantRef,
} from '@application/services/SSOAuthenticationService';
import { OidcService } from '@application/services/OidcService';
import { BillingService } from '@application/services/BillingService';
import { AuthorizeRequest } from '@domain/oidc/OidcTypes';
import { DomainException } from '@domain/saml/exceptions/SAMLExceptions';
import { SessionData } from '@shared/types/saml.types';
import { samlValidationTotal, tenantAuthentications } from '@infrastructure/observability/Metrics';

const FLOW_COOKIE = 'saml_flow';

// El IdP devuelve la respuesta con un POST desde otro sitio, y en ese caso el
// navegador no envía cookies SameSite=Lax o Strict. Esta cookie es la única
// SameSite=None: solo lleva el identificador del login en curso y dura poco.
const flowCookieOptions = {
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'none',
} as const;

export class LoginFlowHandler {
  constructor(
    private sso: SSOAuthenticationService,
    private oidc: OidcService,
    private billing: BillingService
  ) {}

  async begin(
    reply: FastifyReply,
    idpId: string,
    tenant?: TenantRef,
    oidc?: AuthorizeRequest
  ): Promise<FastifyReply> {
    const { redirectUrl, flowId } = await this.sso.startLogin(idpId, tenant, oidc);
    reply.setCookie(FLOW_COOKIE, flowId, { ...flowCookieOptions, maxAge: LOGIN_FLOW_TTL_SECONDS });
    return reply.redirect(redirectUrl);
  }

  async finish(
    request: FastifyRequest,
    reply: FastifyReply,
    tenant?: TenantRef & { stripeCustomerId?: string }
  ): Promise<FastifyReply> {
    const body = (request.body ?? {}) as { SAMLResponse?: string; RelayState?: string };
    if (typeof body.SAMLResponse !== 'string' || !body.SAMLResponse) {
      return reply.status(400).send({
        error: 'Missing SAML Response',
        message: 'SAMLResponse field is required',
      });
    }

    const flowId = request.cookies[FLOW_COOKIE];
    if (flowId) {
      reply.clearCookie(FLOW_COOKIE, flowCookieOptions);
    }

    let result: { session: SessionData; oidc?: AuthorizeRequest };
    try {
      result = await this.sso.completeLogin({
        samlResponse: body.SAMLResponse,
        relayState: body.RelayState,
        flowId,
        idpId: tenant ? undefined : (request.query as { idp?: string }).idp,
        tenant,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'] || 'Unknown',
      });
    } catch (error) {
      if (!(error instanceof DomainException)) {
        throw error;
      }
      this.count(tenant, 'failure');
      return reply.status(400).send({
        error: 'SAML validation failed',
        message: error.message,
      });
    }

    const { session, oidc } = result;
    // Identificador de sesión nuevo tras autenticar (evita session fixation).
    await request.session.regenerate();
    request.session.samlSessionId = session.id;
    this.count(tenant, 'success');

    // El cobro no debe retrasar ni impedir el login.
    if (this.billing.enabled && tenant?.stripeCustomerId) {
      this.billing
        .reportUsage(tenant.stripeCustomerId, 1)
        .catch((error) => request.log.error({ err: error, tenant: tenant.slug }, 'Usage report failed'));
    }

    return reply.redirect(
      oidc
        ? await this.oidc.issueCode(oidc, session)
        : flowId
        ? '/dashboard'
        : localPathFromRelayState(body.RelayState)
    );
  }

  private count(tenant: TenantRef | undefined, result: 'success' | 'failure'): void {
    samlValidationTotal.labels(tenant ? 'tenant' : 'global', result).inc();
    if (tenant) {
      tenantAuthentications.labels(tenant.slug, result).inc();
    }
  }
}

// En un login iniciado desde el IdP, RelayState puede traer (en base64) la ruta
// a abrir. Solo se aceptan rutas de este mismo sitio.
export function localPathFromRelayState(relayState?: string): string {
  const path = typeof relayState === 'string' ? Buffer.from(relayState, 'base64').toString() : '';
  if (!path.startsWith('/')) {
    return '/dashboard';
  }
  const base = 'https://saml.invalid';
  const target = URL.canParse(path, base) ? new URL(path, base) : null;
  return target?.origin === base ? `${target.pathname}${target.search}${target.hash}` : '/dashboard';
}
