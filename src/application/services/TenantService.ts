// Servicio de gestión de tenants (organizaciones cliente).
//
// Crea tenants con una clave de API única. La clave se almacena hasheada
// (SHA-256), igual que un token de acceso personal: el texto plano solo se
// devuelve una vez, en la creación, y no puede recuperarse después.

import { randomUUID, randomBytes, createHash } from 'crypto';
import { ITenantRepository } from '@domain/saml/repositories/ITenantRepository';
import {
  ISAMLConfigRepository,
  IAuditLogRepository,
} from '@domain/saml/repositories/SAMLRepositories';
import { IOidcClientRepository, OidcClient } from '@domain/oidc/OidcTypes';
import { Tenant, IdPConfig } from '@shared/types/saml.types';
import { BillingService } from './BillingService';
import { hashClientSecret } from './OidcService';

export interface TenantView {
  id: string;
  name: string;
  slug: string;
  enabled: boolean;
  createdAt: Date;
  stripeCustomerId?: string;
}

export interface CreatedTenant extends TenantView {
  apiKey: string; // texto plano, solo en la creación
}

export interface TenantUsage {
  tenantId: string;
  authentications: number;
  periodDays: number;
  since: string;
}

// Lo que el servicio necesita para dar de alta un IdP. Se inyecta desde el
// composition root para no acoplar la aplicación a samlify ni a la red.
export interface IdPInspector {
  inspect(config: IdPConfig): {
    entityID: string;
    singleSignOnServiceUrl: string;
    singleLogoutServiceUrl?: string;
    certificateExpiresAt: Date;
  };
  fetchMetadata(url: string): Promise<string>;
}

export interface RegisterIdPInput {
  id: string;
  name?: string;
  // Opción recomendada: la metadata del IdP, pegada o por URL.
  metadataXml?: string;
  metadataUrl?: string;
  // Alternativa: los tres datos sueltos.
  entityID?: string;
  singleSignOnServiceUrl?: string;
  singleLogoutServiceUrl?: string;
  certificateContent?: string;
  attributeMapping?: Record<string, string>;
}

export interface IdPView {
  id: string;
  name: string;
  tenantId?: string;
  entityID: string;
  singleSignOnServiceUrl: string;
  singleLogoutServiceUrl?: string;
  enabled: boolean;
  certificateExpiresAt: string | null;
}

export type OidcClientView = Omit<OidcClient, 'secretHash'>;

// El dato existe pero pertenece a otro: se traduce a HTTP 409.
export class ConflictError extends Error {}

export function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export class TenantService {
  constructor(
    private tenantRepository: ITenantRepository,
    private samlConfigRepository: ISAMLConfigRepository,
    private idpInspector: IdPInspector,
    private oidcClientRepository: IOidcClientRepository,
    private auditLogRepository: IAuditLogRepository,
    private billingService?: BillingService
  ) {}

  async createTenant(name: string): Promise<CreatedTenant> {
    const trimmed = name?.trim();
    if (!trimmed) {
      throw new Error('Tenant name is required');
    }

    const baseSlug = slugify(trimmed) || `tenant-${Date.now()}`;
    const slug = await this.ensureUniqueSlug(baseSlug);

    const apiKey = `vmd_${randomBytes(24).toString('hex')}`;
    const tenant: Tenant = {
      id: randomUUID(),
      name: trimmed,
      slug,
      apiKeyHash: hashApiKey(apiKey),
      enabled: true,
      createdAt: new Date(),
    };

    await this.tenantRepository.save(tenant);
    await this.audit('tenant.created', { tenantId: tenant.id });
    return { ...this.toView(tenant), apiKey };
  }

  async listTenants(): Promise<TenantView[]> {
    const tenants = await this.tenantRepository.getAll();
    return tenants.map((t) => this.toView(t));
  }

  async getTenant(id: string): Promise<TenantView | null> {
    const tenant = await this.tenantRepository.findById(id);
    return tenant ? this.toView(tenant) : null;
  }

  async getTenantBySlug(slug: string): Promise<TenantView | null> {
    const tenant = await this.tenantRepository.findBySlug(slug);
    return tenant ? this.toView(tenant) : null;
  }

  async setEnabled(id: string, enabled: boolean): Promise<TenantView | null> {
    const tenant = await this.tenantRepository.findById(id);
    if (!tenant) {
      return null;
    }
    const updated: Tenant = { ...tenant, enabled };
    await this.tenantRepository.save(updated);
    await this.audit(enabled ? 'tenant.enabled' : 'tenant.disabled', { tenantId: id });
    return this.toView(updated);
  }

  async deleteTenant(id: string): Promise<boolean> {
    const tenant = await this.tenantRepository.findById(id);
    if (!tenant) {
      return false;
    }
    // Primero lo que da acceso; al final el tenant. Si algo falla a medias, se
    // puede repetir el borrado sin dejar un IdP huérfano que siga funcionando.
    for (const idp of await this.tenantIdPs(id)) {
      await this.samlConfigRepository.delete(idp.id);
    }
    for (const client of await this.oidcClientRepository.findByTenant(id)) {
      await this.oidcClientRepository.delete(client.id);
    }
    await this.tenantRepository.delete(id);
    await this.audit('tenant.deleted', { tenantId: id });
    return true;
  }

  // Da de alta la facturación de un tenant: crea el customer en Stripe y, si hay
  // precio configurado, la suscripción medida. No-op si billing está deshabilitado.
  async attachBilling(id: string): Promise<TenantView | null> {
    const tenant = await this.tenantRepository.findById(id);
    if (!tenant) {
      return null;
    }
    if (!this.billingService?.enabled) {
      throw new Error('Billing is not enabled (STRIPE_SECRET_KEY missing)');
    }
    if (tenant.stripeCustomerId) {
      return this.toView(tenant);
    }
    const customerId = await this.billingService.createCustomer(tenant.name, tenant.id);
    if (customerId) {
      await this.billingService.createSubscription(customerId);
    }
    const updated: Tenant = { ...tenant, stripeCustomerId: customerId ?? undefined };
    await this.tenantRepository.save(updated);
    return this.toView(updated);
  }

  // Autentica una clave de API de tenant. Devuelve el tenant si la clave es
  // válida y el tenant está habilitado.
  async authenticateApiKey(apiKey: string): Promise<Tenant | null> {
    if (!apiKey) {
      return null;
    }
    const tenant = await this.tenantRepository.findByApiKeyHash(hashApiKey(apiKey));
    if (!tenant || !tenant.enabled) {
      return null;
    }
    return tenant;
  }

  async registerIdP(tenantId: string, input: RegisterIdPInput): Promise<IdPView | null> {
    const tenant = await this.tenantRepository.findById(tenantId);
    if (!tenant) {
      return null;
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.id ?? '')) {
      throw new Error('IdP id must use lowercase letters, numbers and hyphens');
    }
    // El id es único en todo el gateway: sin esta comprobación, un alta podría
    // reemplazar el IdP de otra empresa.
    const existing = await this.samlConfigRepository.getByIdP(input.id);
    if (existing && existing.tenantId !== tenantId) {
      throw new ConflictError(`IdP id is already in use: ${input.id}`);
    }

    const material = input.metadataUrl
      ? await this.idpInspector.fetchMetadata(input.metadataUrl)
      : input.metadataXml ?? input.certificateContent;
    if (!material) {
      throw new Error('Provide metadataUrl, metadataXml or certificateContent');
    }
    const draft: IdPConfig = {
      id: input.id,
      name: input.name?.trim() || input.id,
      entityID: input.entityID ?? '',
      singleSignOnServiceUrl: input.singleSignOnServiceUrl ?? '',
      singleLogoutServiceUrl: input.singleLogoutServiceUrl,
      identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      certificatePath: '',
      certificateContent: material,
      enabled: true,
      attributeMapping: input.attributeMapping,
      tenantId,
    };
    const { entityID, singleSignOnServiceUrl, singleLogoutServiceUrl } =
      this.idpInspector.inspect(draft);
    const config: IdPConfig = {
      ...draft,
      entityID,
      singleSignOnServiceUrl,
      singleLogoutServiceUrl,
    };
    await this.samlConfigRepository.save(config);
    await this.audit(existing ? 'idp.updated' : 'idp.created', { tenantId, idpId: config.id });
    return this.toIdPView(config);
  }

  async deleteIdP(tenantId: string, idpId: string): Promise<boolean> {
    const config = await this.samlConfigRepository.getByIdP(idpId);
    if (!config || config.tenantId !== tenantId) {
      return false;
    }
    await this.samlConfigRepository.delete(idpId);
    await this.audit('idp.deleted', { tenantId, idpId });
    return true;
  }

  async listIdPs(tenantId: string): Promise<IdPView[]> {
    return (await this.tenantIdPs(tenantId)).map((config) => this.toIdPView(config));
  }

  // --- Aplicaciones (clientes OIDC) -----------------------------------------

  // El secreto se devuelve una sola vez; se guarda su hash.
  async createOidcClient(
    tenantId: string,
    input: { name?: string; redirectUris?: string[]; postLogoutRedirectUris?: string[] }
  ): Promise<(OidcClientView & { clientSecret: string }) | null> {
    const tenant = await this.tenantRepository.findById(tenantId);
    if (!tenant) {
      return null;
    }
    const name = input.name?.trim();
    const redirectUris = input.redirectUris ?? [];
    const postLogoutRedirectUris = input.postLogoutRedirectUris ?? [];
    if (!name || redirectUris.length === 0) {
      throw new Error('name and at least one redirectUris entry are required');
    }
    [...redirectUris, ...postLogoutRedirectUris].forEach(assertRedirectUri);

    const clientSecret = randomBytes(32).toString('base64url');
    const client: OidcClient = {
      id: randomUUID(),
      tenantId,
      name,
      secretHash: hashClientSecret(clientSecret),
      redirectUris,
      postLogoutRedirectUris,
      createdAt: new Date(),
    };
    await this.oidcClientRepository.save(client);
    await this.audit('client.created', { tenantId, clientId: client.id });
    return { ...toClientView(client), clientSecret };
  }

  async listOidcClients(tenantId: string): Promise<OidcClientView[]> {
    return (await this.oidcClientRepository.findByTenant(tenantId)).map(toClientView);
  }

  async deleteOidcClient(tenantId: string, clientId: string): Promise<boolean> {
    const client = await this.oidcClientRepository.findById(clientId);
    if (!client || client.tenantId !== tenantId) {
      return false;
    }
    await this.oidcClientRepository.delete(clientId);
    await this.audit('client.deleted', { tenantId, clientId });
    return true;
  }

  // Uso facturable: autenticaciones exitosas del tenant en los últimos N días,
  // agregadas desde el registro de auditoría (fuente de verdad persistida).
  async getUsage(tenantId: string, periodDays = 30): Promise<TenantUsage | null> {
    const tenant = await this.tenantRepository.findById(tenantId);
    if (!tenant) {
      return null;
    }
    const since = new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000);
    const idps = await this.tenantIdPs(tenantId);
    const authentications = await this.auditLogRepository.countAuthentications(
      idps.map((c) => c.id),
      since
    );
    return {
      tenantId,
      authentications,
      periodDays,
      since: since.toISOString(),
    };
  }

  private async tenantIdPs(tenantId: string): Promise<IdPConfig[]> {
    const all = await this.samlConfigRepository.getAll();
    return all.filter((config) => config.tenantId === tenantId);
  }

  private toIdPView(config: IdPConfig): IdPView {
    let certificateExpiresAt: string | null = null;
    try {
      certificateExpiresAt = this.idpInspector.inspect(config).certificateExpiresAt.toISOString();
    } catch {
      // Material ilegible: se informa como null en vez de ocultar el IdP.
    }
    return {
      id: config.id,
      name: config.name,
      tenantId: config.tenantId,
      entityID: config.entityID,
      singleSignOnServiceUrl: config.singleSignOnServiceUrl,
      singleLogoutServiceUrl: config.singleLogoutServiceUrl,
      enabled: config.enabled,
      certificateExpiresAt,
    };
  }

  private async audit(action: string, details: Record<string, unknown>): Promise<void> {
    await this.auditLogRepository.save({
      id: randomUUID(),
      timestamp: new Date(),
      eventType: 'CONFIG_UPDATED',
      status: 'SUCCESS',
      details: { action, ...details },
    });
  }

  private async ensureUniqueSlug(base: string): Promise<string> {
    let candidate = base;
    let suffix = 1;
    while (await this.tenantRepository.findBySlug(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    return candidate;
  }

  private toView(tenant: Tenant): TenantView {
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      enabled: tenant.enabled,
      createdAt: tenant.createdAt,
      stripeCustomerId: tenant.stripeCustomerId,
    };
  }
}

function toClientView(client: OidcClient): OidcClientView {
  const { id, tenantId, name, redirectUris, postLogoutRedirectUris, createdAt } = client;
  return { id, tenantId, name, redirectUris, postLogoutRedirectUris, createdAt };
}

// Solo HTTPS; HTTP se admite únicamente en la máquina de desarrollo.
function assertRedirectUri(value: string): void {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
  const allowed = url?.protocol === 'https:' || (url?.protocol === 'http:' && local);
  if (!allowed || value.includes('#')) {
    throw new Error(`Invalid redirect URI: ${value}`);
  }
}
