// Proveedor OpenID Connect — /oidc/*

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OidcError, OidcService } from '@application/services/OidcService';
import { SSOAuthenticationService } from '@application/services/SSOAuthenticationService';
import { TenantService } from '@application/services/TenantService';
import { LoginFlowHandler } from '../LoginFlowHandler';

type Params = Record<string, string | undefined>;

// Un parámetro repetido llega como arreglo; el protocolo lo prohíbe.
function singleValues(input: unknown): Params {
  const params = (input ?? {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(params)) {
    if (typeof value !== 'string') {
      throw new OidcError('invalid_request', `Parameter ${name} must appear once`);
    }
  }
  return params as Params;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export async function oidcRoutes(
  fastify: FastifyInstance,
  oidc: OidcService,
  sso: SSOAuthenticationService,
  tenants: TenantService,
  flow: LoginFlowHandler
) {
  fastify.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (!(error instanceof OidcError)) {
      const status = error.statusCode ?? 500;
      if (status < 500) {
        return reply.status(status).send({ error: 'invalid_request', error_description: error.message });
      }
      request.log.error({ err: error }, 'OIDC request failed');
      return reply.status(500).send({ error: 'server_error' });
    }
    if (error.redirectTo) {
      return reply.redirect(error.redirectTo);
    }
    if (error.status === 401) {
      reply.header('WWW-Authenticate', error.code === 'invalid_token' ? 'Bearer error="invalid_token"' : 'Basic');
    }
    return reply
      .status(error.status)
      .send({ error: error.code, error_description: error.message });
  });

  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
  });

  fastify.get('/.well-known/openid-configuration', async () => oidc.discovery());
  fastify.get('/jwks', async () => oidc.jwks());

  fastify.get('/authorize', async (request: FastifyRequest, reply: FastifyReply) => {
    const { idp, prompt, max_age, ...query } = singleValues(request.query);
    const { request: authorize, tenant } = await oidc.validateAuthorize(query);

    // Sesión ya abierta en la misma empresa: entra sin volver al IdP.
    if (prompt !== 'login') {
      const session = await sso.getActiveSession(request.session.samlSessionId);
      const age = session ? (Date.now() - session.createdAt.getTime()) / 1000 : 0;
      const recent = max_age === undefined || age <= Number(max_age);
      if (session && session.tenantId === tenant.id && recent) {
        return reply.redirect(await oidc.issueCode(authorize, session));
      }
      if (prompt === 'none') {
        return reply.redirect(oidc.loginRequiredUrl(authorize));
      }
    }

    const available = await sso.listIdPs(tenant);
    const chosen = idp
      ? available.find((config) => config.id === idp)
      : available.length === 1
      ? available[0]
      : undefined;
    if (chosen) {
      return flow.begin(reply, chosen.id, tenant, authorize);
    }
    if (available.length === 0) {
      throw new OidcError('invalid_request', 'This organization has no identity provider');
    }

    // Varios IdP: la persona elige con cuál entrar.
    const links = available.map((config) => {
      const params = new URLSearchParams(request.query as Record<string, string>);
      params.set('idp', config.id);
      return `<li><a href="authorize?${escapeHtml(params.toString())}">${escapeHtml(config.name)}</a></li>`;
    });
    return reply
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Entrar a ${escapeHtml(tenant.name)}</title><link rel="stylesheet" href="/admin/console/console.css"></head><body><main class="choose"><h1>Entrar a ${escapeHtml(tenant.name)}</h1><p>Elige la cuenta con la que trabajas.</p><ul>${links.join('')}</ul></main></body></html>`
      );
  });

  // Todas las personas de una empresa pasan por la IP de su servidor, así que
  // estas dos rutas necesitan un límite mayor que las de navegador.
  const serverToServer = { config: { rateLimit: { max: 1200, timeWindow: '1 minute' } } };

  fastify.post('/token', serverToServer, async (request) =>
    oidc.exchangeCode(singleValues(request.body), request.headers.authorization)
  );
  fastify.get('/userinfo', serverToServer, async (request) =>
    oidc.userInfo(request.headers.authorization)
  );

  fastify.get('/logout', async (request, reply) => {
    const { subject, returnTo } = await oidc.validateLogout(singleValues(request.query));
    const session = await sso.getActiveSession(request.session.samlSessionId);
    if (!session || session.userId !== subject) {
      return reply.redirect(returnTo ?? '/dashboard');
    }
    const tenant = session.tenantId ? await tenants.getTenant(session.tenantId) : null;
    const idpLogoutUrl = await sso.logout(session, request.ip, tenant ?? undefined, returnTo);
    await request.session.destroy();
    return reply.redirect(idpLogoutUrl ?? returnTo ?? '/dashboard');
  });
}
