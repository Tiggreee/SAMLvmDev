// Factoría del pool de PostgreSQL.
//
// El repositorio depende de la interfaz mínima `PgQueryable` (solo `query`),
// lo que permite inyectar tanto un `pg.Pool` real como un pool en memoria
// (pg-mem) en pruebas, sin acoplar el dominio al driver.

import pg from 'pg';
import { runMigrations } from './Migrations';

export interface PgQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

export interface PostgresPool extends PgQueryable {
  connect(): Promise<PgQueryable & { release(): void }>;
  end(): Promise<void>;
}

// Identificador arbitrario y fijo del candado de migraciones.
const MIGRATION_LOCK = 727001;

/**
 * Crea un pool de PostgreSQL a partir de `DATABASE_URL`.
 *
 * `DATABASE_SSL`:
 *  - `true`: TLS verificando el certificado del servidor (Neon, Azure).
 *  - `no-verify`: TLS sin verificarlo. Solo para redes privadas cuyo proveedor
 *    usa un certificado autofirmado: no protege contra suplantación.
 */
export function createPostgresPool(connectionString: string): PostgresPool {
  const max = parseInt(process.env.DATABASE_POOL_SIZE || '10', 10);
  const mode = process.env.DATABASE_SSL;
  const ssl =
    mode === 'true'
      ? { rejectUnauthorized: true }
      : mode === 'no-verify'
      ? { rejectUnauthorized: false }
      : undefined;
  const pool = new pg.Pool({ connectionString, max, ...(ssl ? { ssl } : {}) });
  // Sin este manejador, un corte de conexión ociosa terminaría el proceso.
  pool.on('error', (error) => console.error('PostgreSQL:', error.message));
  return pool as unknown as PostgresPool;
}

/**
 * Migra usando una sola conexión y un candado de sesión, de modo que varias
 * instancias que arrancan a la vez no apliquen la misma migración.
 */
export async function migrateDatabase(pool: PostgresPool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    try {
      return await runMigrations(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
    }
  } finally {
    client.release();
  }
}
