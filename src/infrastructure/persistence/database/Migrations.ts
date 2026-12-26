// Migraciones de esquema. Cada una se aplica una sola vez y queda registrada en
// `schema_migrations`. Para cambiar el esquema se agrega una nueva al final;
// las ya publicadas no se editan.
//
// La primera usa IF NOT EXISTS porque adopta bases creadas antes de que
// existiera este registro.

import type { PgQueryable } from './PostgresPool';

interface Migration {
  id: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    id: '001_initial',
    statements: [
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id            TEXT        PRIMARY KEY,
        timestamp     TIMESTAMPTZ NOT NULL,
        event_type    TEXT        NOT NULL,
        user_id       TEXT,
        idp_name      TEXT,
        ip_address    TEXT,
        user_agent    TEXT,
        details       JSONB,
        status        TEXT        NOT NULL,
        error_message TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs (user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_event_type ON audit_logs (event_type)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs (timestamp)`,
      `CREATE TABLE IF NOT EXISTS idp_configs (
        id                  TEXT    PRIMARY KEY,
        name                TEXT    NOT NULL,
        entity_id           TEXT    NOT NULL,
        sso_url             TEXT    NOT NULL,
        slo_url             TEXT,
        identifier_format   TEXT    NOT NULL,
        certificate_path    TEXT    NOT NULL,
        certificate_content TEXT,
        enabled             BOOLEAN NOT NULL DEFAULT TRUE,
        attribute_mapping   JSONB,
        signature_algorithm TEXT,
        digest_algorithm    TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS tenants (
        id                 TEXT        PRIMARY KEY,
        name               TEXT        NOT NULL,
        slug               TEXT        NOT NULL UNIQUE,
        api_key_hash       TEXT        NOT NULL,
        enabled            BOOLEAN     NOT NULL DEFAULT TRUE,
        created_at         TIMESTAMPTZ NOT NULL,
        stripe_customer_id TEXT
      )`,
    ],
  },
  {
    id: '002_idp_tenant',
    statements: [
      `ALTER TABLE idp_configs ADD COLUMN tenant_id TEXT`,
      `CREATE INDEX idx_idp_configs_tenant_id ON idp_configs (tenant_id)`,
    ],
  },
  {
    id: '003_oidc_clients',
    statements: [
      `CREATE TABLE oidc_clients (
        id                        TEXT        PRIMARY KEY,
        tenant_id                 TEXT        NOT NULL,
        name                      TEXT        NOT NULL,
        secret_hash               TEXT        NOT NULL,
        redirect_uris             JSONB       NOT NULL,
        post_logout_redirect_uris JSONB       NOT NULL,
        created_at                TIMESTAMPTZ NOT NULL
      )`,
      `CREATE INDEX idx_oidc_clients_tenant_id ON oidc_clients (tenant_id)`,
    ],
  },
];

/** Aplica las migraciones pendientes y devuelve sus identificadores. */
export async function runMigrations(db: PgQueryable): Promise<string[]> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      id         TEXT        PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL
    )`
  );
  const result = await db.query(`SELECT id FROM schema_migrations`);
  const applied = new Set((result.rows as { id: string }[]).map((row) => row.id));
  const executed: string[] = [];

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) {
      continue;
    }
    await db.query('BEGIN');
    try {
      for (const statement of migration.statements) {
        await db.query(statement);
      }
      await db.query(`INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)`, [
        migration.id,
        new Date(),
      ]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    executed.push(migration.id);
  }
  return executed;
}
