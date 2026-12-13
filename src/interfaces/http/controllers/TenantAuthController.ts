// Controlador SSO multi-tenant — rutas bajo /saml/t/:slug/*.
//
// Aísla el flujo SAML por organización: el login solo permite IdP del tenant y
// el ACS resuelve la respuesta únicamente contra los IdP de ese tenant.

import { FastifyRequest, FastifyReply } from 'fastify';
import { TenantService } from '@application/services/TenantService';
import { SSOAuthenticationService } from '@application/services/SSOAuthenticationService';
import { BillingService } from '@application/services/BillingService';
import { tenantAuthentications } from '@infrastructure/observability/Metrics';
import { getRelayStateRedirect } from './RelayStateRedirect';
import { forgetRequest, pendingRequest, rememberRequest } from './PendingSAMLRequest';

export class TenantAuthController {
  constructor(
    private tenantService: TenantService,
    private ssoAuthService: SSOAuthenticationService,
    private billingService?: BillingService
  ) {}

  async initiateLogin(request: FastifyRequest, reply: FastifyReply) {
    const { slug } = request.params as { slug: string };
    const { idp } = request.query as { idp?: string };

    const tenant = await this.resolveEnabledTenant(slug, reply);
    if (!tenant) {
      return reply;
    }
    if (!idp) {
      return reply.status(400).send({ error: 'Missing IdP parameter', message: 'Query parameter "idp" is required' });
    }

    // El IdP solicitado debe pertenecer al tenant.
    const tenantIdps = await this.tenantService.listIdPs(tenant.id);
    if (!tenantIdps.some((c) => c.id === idp)) {
      return reply.status(404).send({ error: 'IdP not found', message: `IdP ${idp} is not registered for tenant ${slug}` });
    }

    try {
      const result = await this.ssoAuthService.initiateLogin(idp);
      request.session.relayState = result.relayState;
      request.session.samlRequestId = result.requestId;
      request.session.idp = idp;
      request.session.tenantId = tenant.id;
      rememberRequest(reply, { idp, requestId: result.requestId, relayState: result.relayState });
      return reply.status(302).redirect(result.redirectUrl);
    } catch (error) {
      return reply.status(400).send({
        error: 'Login initiation failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  async assertionConsumerService(request: FastifyRequest, reply: FastifyReply) {
    const { slug } = request.params as { slug: string };
    const { SAMLResponse, RelayState } = (request.body as { SAMLResponse?: string; RelayState?: string }) || {};

    const tenant = await this.resolveEnabledTenant(slug, reply);
    if (!tenant) {
      return reply;
    }
    if (!SAMLResponse) {
      return reply.status(400).send({ error: 'Missing SAML Response', message: 'SAMLResponse field is required' });
    }

    // Resolución aislada: solo entre los IdP del tenant.
    const tenantIdps = await this.tenantService.listIdPs(tenant.id);
    const allowedIds = tenantIdps.map((c) => c.id);
    const pending = pendingRequest(request, SAMLResponse);
    const idp =
      (pending.idp && allowedIds.includes(pending.idp) ? pending.idp : null) ||
      this.ssoAuthService.resolveIdPByIssuerScoped(SAMLResponse, allowedIds);

    if (!idp) {
      return reply.status(400).send({
        error: 'Unresolved IdP',
        message: `No matching IdP for tenant ${slug}`,
      });
    }

    const redirectUrl = getRelayStateRedirect(RelayState, pending.relayState);
    if (redirectUrl === null) {
      return reply.status(400).send({ error: 'Invalid RelayState' });
    }

    const ipAddress = request.ip;
    const userAgent = request.headers['user-agent'] || 'Unknown';

    try {
      const result = await this.ssoAuthService.processSAMLResponseAndCreateSession(
        SAMLResponse,
        idp,
        ipAddress,
        userAgent,
        pending.requestId
      );
      request.session.userId = result.userId;
      request.session.email = result.email;
      request.session.samlSessionId = result.sessionId;
      request.session.idp = idp;
      request.session.tenantId = tenant.id;
      request.session.authenticated = true;
      request.session.relayState = undefined;
      request.session.samlRequestId = undefined;
      forgetRequest(reply);

      tenantAuthentications.labels(tenant.slug, 'success').inc();

      // Reporte de consumo a Stripe (fire-and-forget): no interrumpe el login.
      if (this.billingService?.enabled && tenant.stripeCustomerId) {
        this.billingService
          .reportUsage(tenant.stripeCustomerId, 1)
          .catch(() => undefined);
      }

      return reply.status(302).redirect(redirectUrl);
    } catch (error) {
      tenantAuthentications.labels(tenant.slug, 'failure').inc();
      return reply.status(400).send({
        error: 'SAML validation failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private async resolveEnabledTenant(slug: string, reply: FastifyReply) {
    const tenant = await this.tenantService.getTenantBySlug(slug);
    if (!tenant) {
      reply.status(404).send({ error: 'Tenant not found', message: `Unknown tenant: ${slug}` });
      return null;
    }
    if (!tenant.enabled) {
      reply.status(403).send({ error: 'Tenant disabled', message: `Tenant ${slug} is disabled` });
      return null;
    }
    return tenant;
  }
}
