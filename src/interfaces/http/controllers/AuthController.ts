// Rutas SAML. Las mismas operaciones sirven para los IdP globales y, con
// `tenant`, para los de una empresa.

import { FastifyRequest, FastifyReply } from 'fastify';
import { SSOAuthenticationService, TenantRef } from '@application/services/SSOAuthenticationService';
import { DomainException } from '@domain/saml/exceptions/SAMLExceptions';
import { LoginFlowHandler } from '../LoginFlowHandler';

export class AuthController {
  constructor(private sso: SSOAuthenticationService, private flow: LoginFlowHandler) {}

  // GET .../login?idp=
  async initiateLogin(request: FastifyRequest, reply: FastifyReply, tenant?: TenantRef) {
    const { idp } = request.query as { idp?: string };
    if (!idp) {
      return reply.status(400).send({
        error: 'Missing IdP parameter',
        message: 'Query parameter "idp" is required',
      });
    }
    try {
      return await this.flow.begin(reply, idp, tenant);
    } catch (error) {
      if (!(error instanceof DomainException)) {
        throw error;
      }
      return reply.status(tenant ? 404 : 400).send({
        error: 'Login initiation failed',
        message: error.message,
      });
    }
  }

  // POST .../acs
  async assertionConsumerService(
    request: FastifyRequest,
    reply: FastifyReply,
    tenant?: TenantRef & { stripeCustomerId?: string }
  ) {
    return this.flow.finish(request, reply, tenant);
  }

  // GET .../metadata: lo que se carga en el IdP para dar de alta este SP.
  async getMetadata(_request: FastifyRequest, reply: FastifyReply, tenant?: TenantRef) {
    return reply
      .header('Content-Type', 'application/samlmetadata+xml')
      .header('Content-Disposition', 'attachment; filename="sp-metadata.xml"')
      .send(this.sso.getMetadata(tenant));
  }

  // POST .../slo: la persona cierra su sesión desde aquí. Si el IdP admite
  // logout, `idpLogoutUrl` es a donde hay que mandar el navegador.
  async logout(request: FastifyRequest, reply: FastifyReply, tenant?: TenantRef) {
    const session = await this.sso.getActiveSession(request.session.samlSessionId);
    if (!session || session.tenantId !== tenant?.id) {
      return reply.status(401).send({
        error: 'Not authenticated',
        message: 'No active session found',
      });
    }
    const idpLogoutUrl = await this.sso.logout(session, request.ip, tenant);
    await request.session.destroy();
    return reply.send({ success: true, message: 'Logged out successfully', idpLogoutUrl });
  }

  // GET .../slo: mensajes de logout del IdP a través del navegador.
  async idpLogout(request: FastifyRequest, reply: FastifyReply, tenant?: TenantRef) {
    const query = request.query as { SAMLRequest?: string; SAMLResponse?: string; RelayState?: string };
    if (query.SAMLResponse) {
      const returnTo = await this.sso.takeLogoutReturn(query.RelayState);
      return returnTo ? reply.redirect(returnTo) : reply.send({ success: true });
    }
    if (!query.SAMLRequest) {
      return reply.status(400).send({ error: 'Missing SAML logout message' });
    }
    try {
      const rawQuery = request.url.slice(request.url.indexOf('?') + 1);
      const responseUrl = await this.sso.handleIdPLogout(rawQuery, request.ip, tenant);
      return responseUrl ? reply.redirect(responseUrl) : reply.send({ success: true });
    } catch (error) {
      if (!(error instanceof DomainException)) {
        throw error;
      }
      return reply.status(400).send({ error: 'Invalid logout request', message: error.message });
    }
  }

  // GET /saml/login-options: solo IdP globales. Los de cada empresa no se
  // publican, porque revelarían la lista de clientes.
  async getLoginOptions(_request: FastifyRequest, reply: FastifyReply) {
    const idps = (await this.sso.listIdPs()).map((config) => config.id);
    return reply.send({ idps, loginUrl: '/saml/login' });
  }

  // GET /saml/status
  async getStatus(request: FastifyRequest, reply: FastifyReply) {
    const session = await this.sso.getActiveSession(request.session.samlSessionId);
    return reply.send({
      status: 'ok',
      authenticated: session !== null,
      idp: session?.idpName,
      timestamp: new Date().toISOString(),
    });
  }

  // GET /dashboard: destino por defecto cuando no hay una aplicación OIDC.
  async getDashboard(request: FastifyRequest, reply: FastifyReply) {
    const session = await this.sso.getActiveSession(request.session.samlSessionId);
    return reply.send({
      status: 'ok',
      authenticated: session !== null,
      email: session?.email ?? null,
      idp: session?.idpName ?? null,
    });
  }
}
