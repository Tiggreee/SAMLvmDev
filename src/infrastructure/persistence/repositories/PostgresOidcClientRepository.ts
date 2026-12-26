import { IOidcClientRepository, OidcClient } from '@domain/oidc/OidcTypes';
import { PgQueryable } from '../database/PostgresPool';

interface OidcClientRow {
  id: string;
  tenant_id: string;
  name: string;
  secret_hash: string;
  redirect_uris: string[] | string;
  post_logout_redirect_uris: string[] | string;
  created_at: Date | string;
}

const parseList = (value: string[] | string): string[] =>
  typeof value === 'string' ? (JSON.parse(value) as string[]) : value;

export class PostgresOidcClientRepository implements IOidcClientRepository {
  constructor(private readonly db: PgQueryable) {}

  async save(client: OidcClient): Promise<void> {
    await this.db.query(
      `INSERT INTO oidc_clients
         (id, tenant_id, name, secret_hash, redirect_uris, post_logout_redirect_uris, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        client.id,
        client.tenantId,
        client.name,
        client.secretHash,
        JSON.stringify(client.redirectUris),
        JSON.stringify(client.postLogoutRedirectUris),
        client.createdAt,
      ]
    );
  }

  async findById(id: string): Promise<OidcClient | null> {
    const result = await this.db.query(`SELECT * FROM oidc_clients WHERE id = $1`, [id]);
    const row = (result.rows as OidcClientRow[])[0];
    return row ? this.mapRow(row) : null;
  }

  async findByTenant(tenantId: string): Promise<OidcClient[]> {
    const result = await this.db.query(
      `SELECT * FROM oidc_clients WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantId]
    );
    return (result.rows as OidcClientRow[]).map((row) => this.mapRow(row));
  }

  async delete(id: string): Promise<void> {
    await this.db.query(`DELETE FROM oidc_clients WHERE id = $1`, [id]);
  }

  private mapRow(row: OidcClientRow): OidcClient {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      secretHash: row.secret_hash,
      redirectUris: parseList(row.redirect_uris),
      postLogoutRedirectUris: parseList(row.post_logout_redirect_uris),
      createdAt: new Date(row.created_at),
    };
  }
}
