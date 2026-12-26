// Rutas SAML por tenant — /saml/t/:slug/*
//
// Un tenant desconocido o deshabilitado se rechaza aquí, antes de cualquier
// operación. La única excepción es el logout: siempre debe poder cerrarse una
// sesión.

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { TenantService, TenantView } from '@application/services/TenantService';
import { AuthController } from '../controllers/AuthController';

type TenantHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
  tenant: TenantView
) => Promise<unknown>;

export async function tenantAuthRoutes(
  fastify: FastifyInstance,
  controller: AuthController,
  tenants: TenantService
) {
  const withTenant =
    (handler: TenantHandler, allowDisabled = false) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { slug } = request.params as { slug: string };
      const tenant = await tenants.getTenantBySlug(slug);
      if (!tenant) {
        return reply.status(404).send({ error: 'Tenant not found', message: `Unknown tenant: ${slug}` });
      }
      if (!tenant.enabled && !allowDisabled) {
        return reply.status(403).send({ error: 'Tenant disabled', message: `Tenant ${slug} is disabled` });
      }
      return handler(request, reply, tenant);
    };

  fastify.get('/t/:slug/login', withTenant((req, reply, t) => controller.initiateLogin(req, reply, t)));
  fastify.post('/t/:slug/acs', withTenant((req, reply, t) => controller.assertionConsumerService(req, reply, t)));
  fastify.get('/t/:slug/metadata', withTenant((req, reply, t) => controller.getMetadata(req, reply, t)));
  fastify.get('/t/:slug/slo', withTenant((req, reply, t) => controller.idpLogout(req, reply, t), true));
  fastify.post('/t/:slug/slo', withTenant((req, reply, t) => controller.logout(req, reply, t), true));
}
