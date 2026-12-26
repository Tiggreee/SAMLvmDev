// Controlador del panel de administración.
//
// Gestiona el ciclo de vida de los tenants y sus IdP. Protegido por la clave
// maestra de administración (ADMIN_API_KEY) mediante el hook en adminRoutes.

import { FastifyRequest, FastifyReply } from 'fastify';
import { ConflictError, RegisterIdPInput, TenantService } from '@application/services/TenantService';
import { safeEqual } from '../safeEqual';

interface CreateTenantBody {
  name: string;
}

interface SetEnabledBody {
  enabled: boolean;
}

export class AdminController {
  constructor(private tenantService: TenantService) {}

  // Login de administrador para la consola: valida la master key y abre sesión
  // (cookie), evitando que el navegador reenvíe la clave en cada petición.
  async login(request: FastifyRequest, reply: FastifyReply) {
    const { key } = (request.body as { key?: string }) || {};
    const configured = process.env.ADMIN_API_KEY;
    if (!configured) {
      return reply.status(503).send({ error: 'Admin disabled', message: 'ADMIN_API_KEY is not configured' });
    }
    if (typeof key !== 'string' || !safeEqual(key, configured)) {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Invalid admin key' });
    }
    await request.session.regenerate();
    request.session.isAdmin = true;
    return reply.status(200).send({ ok: true });
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    await request.session.destroy();
    return reply.status(204).send();
  }

  async createTenant(request: FastifyRequest, reply: FastifyReply) {
    const { name } = (request.body as CreateTenantBody) || {};
    try {
      const created = await this.tenantService.createTenant(name);
      // La apiKey se devuelve una sola vez; el cliente debe almacenarla.
      return reply.status(201).send(created);
    } catch (error) {
      return reply.status(400).send({
        error: 'Tenant creation failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  async listTenants(_request: FastifyRequest, reply: FastifyReply) {
    const tenants = await this.tenantService.listTenants();
    return reply.status(200).send({ tenants });
  }

  async getTenant(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const tenant = await this.tenantService.getTenant(id);
    if (!tenant) {
      return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
    }
    return reply.status(200).send(tenant);
  }

  async setTenantEnabled(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const { enabled } = (request.body as SetEnabledBody) || {};
    if (typeof enabled !== 'boolean') {
      return reply.status(400).send({ error: 'Bad request', message: 'enabled (boolean) is required' });
    }
    const tenant = await this.tenantService.setEnabled(id, enabled);
    if (!tenant) {
      return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
    }
    return reply.status(200).send(tenant);
  }

  async deleteTenant(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const deleted = await this.tenantService.deleteTenant(id);
    if (!deleted) {
      return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
    }
    return reply.status(204).send();
  }

  async registerIdP(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    try {
      const idp = await this.tenantService.registerIdP(id, (request.body ?? {}) as RegisterIdPInput);
      return idp ? reply.status(201).send(idp) : this.tenantNotFound(reply, id);
    } catch (error) {
      return this.rejected(reply, 'IdP registration failed', error);
    }
  }

  async listIdPs(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    if (!(await this.tenantService.getTenant(id))) {
      return this.tenantNotFound(reply, id);
    }
    return reply.send({ idps: await this.tenantService.listIdPs(id) });
  }

  async deleteIdP(request: FastifyRequest, reply: FastifyReply) {
    const { id, idpId } = request.params as { id: string; idpId: string };
    return (await this.tenantService.deleteIdP(id, idpId))
      ? reply.status(204).send()
      : reply.status(404).send({ error: 'Not found', message: `IdP ${idpId} not found` });
  }

  async createClient(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    try {
      // clientSecret se devuelve una sola vez.
      const client = await this.tenantService.createOidcClient(id, (request.body ?? {}) as object);
      return client ? reply.status(201).send(client) : this.tenantNotFound(reply, id);
    } catch (error) {
      return this.rejected(reply, 'Client creation failed', error);
    }
  }

  async listClients(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    if (!(await this.tenantService.getTenant(id))) {
      return this.tenantNotFound(reply, id);
    }
    return reply.send({ clients: await this.tenantService.listOidcClients(id) });
  }

  async deleteClient(request: FastifyRequest, reply: FastifyReply) {
    const { id, clientId } = request.params as { id: string; clientId: string };
    return (await this.tenantService.deleteOidcClient(id, clientId))
      ? reply.status(204).send()
      : reply.status(404).send({ error: 'Not found', message: `Client ${clientId} not found` });
  }

  private tenantNotFound(reply: FastifyReply, id: string) {
    return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
  }

  private rejected(reply: FastifyReply, title: string, error: unknown) {
    return reply.status(error instanceof ConflictError ? 409 : 400).send({
      error: title,
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }

  async getUsage(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const { days } = request.query as { days?: string };
    const periodDays = days ? Math.max(1, Math.min(365, parseInt(days, 10) || 30)) : 30;
    const usage = await this.tenantService.getUsage(id, periodDays);
    if (!usage) {
      return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
    }
    return reply.status(200).send(usage);
  }

  async attachBilling(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    try {
      const tenant = await this.tenantService.attachBilling(id);
      if (!tenant) {
        return reply.status(404).send({ error: 'Not found', message: `Tenant ${id} not found` });
      }
      return reply.status(200).send(tenant);
    } catch (error) {
      return reply.status(400).send({
        error: 'Billing setup failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }
}
