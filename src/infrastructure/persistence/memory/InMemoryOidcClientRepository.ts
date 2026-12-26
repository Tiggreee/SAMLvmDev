import { IOidcClientRepository, OidcClient } from '@domain/oidc/OidcTypes';

export class InMemoryOidcClientRepository implements IOidcClientRepository {
  private readonly clients = new Map<string, OidcClient>();

  async save(client: OidcClient): Promise<void> {
    this.clients.set(client.id, client);
  }

  async findById(id: string): Promise<OidcClient | null> {
    return this.clients.get(id) ?? null;
  }

  async findByTenant(tenantId: string): Promise<OidcClient[]> {
    return Array.from(this.clients.values()).filter((c) => c.tenantId === tenantId);
  }

  async delete(id: string): Promise<void> {
    this.clients.delete(id);
  }
}
