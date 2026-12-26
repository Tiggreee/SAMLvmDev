// Elige dónde se guardan los datos: PostgreSQL y Redis, o memoria.
//
// En producción ambos servicios son obligatorios. En desarrollo, si no están
// disponibles, se usa memoria y se avisa: los datos se pierden al reiniciar.

import type { EnvConfig } from '@infrastructure/config/EnvConfig';
import type {
  IAuditLogRepository,
  ISAMLConfigRepository,
  ISessionRepository,
} from '@domain/saml/repositories/SAMLRepositories';
import type { ITenantRepository } from '@domain/saml/repositories/ITenantRepository';
import type { IOidcClientRepository } from '@domain/oidc/OidcTypes';
import type { IEphemeralStore } from '@domain/saml/ports/IEphemeralStore';
import { createPostgresPool, migrateDatabase } from './database/PostgresPool';
import { buildRedisUrl, connectRedis } from './redis/RedisClient';
import { RedisEphemeralStore } from './redis/RedisEphemeralStore';
import { PostgresAuditLogRepository } from './repositories/PostgresAuditLogRepository';
import { PostgresSAMLConfigRepository } from './repositories/PostgresSAMLConfigRepository';
import { PostgresTenantRepository } from './repositories/PostgresTenantRepository';
import { PostgresOidcClientRepository } from './repositories/PostgresOidcClientRepository';
import { RedisSessionRepository } from './repositories/RedisSessionRepository';
import {
  InMemoryAuditLogRepository,
  InMemorySAMLConfigRepository,
  InMemorySessionRepository,
} from './memory/InMemoryRepositories';
import { InMemoryTenantRepository } from './memory/InMemoryTenantRepository';
import { InMemoryOidcClientRepository } from './memory/InMemoryOidcClientRepository';
import { InMemoryEphemeralStore } from './memory/InMemoryEphemeralStore';

interface DatabaseStores {
  audit: IAuditLogRepository;
  samlConfig: ISAMLConfigRepository;
  tenants: ITenantRepository;
  oidcClients: IOidcClientRepository;
}

interface CacheStores {
  sessions: ISessionRepository;
  ephemeral: IEphemeralStore;
  // Cliente para el almacén de cookies de sesión; ausente en memoria.
  redisClient?: unknown;
}

export interface Persistence extends DatabaseStores, CacheStores {
  // Comprobaciones de /ready: cada una lanza si su servicio no responde.
  checks: Record<string, () => Promise<unknown>>;
  close(): Promise<void>;
}

export async function createPersistence(env: EnvConfig): Promise<Persistence> {
  const checks: Persistence['checks'] = {};
  const closers: (() => Promise<unknown>)[] = [];
  const close = async () => {
    await Promise.all(closers.map((closeOne) => closeOne()));
  };

  const connectDatabase = async (): Promise<DatabaseStores> => {
    if (!env.DATABASE_URL) {
      throw new Error('DATABASE_URL no definido');
    }
    const pool = createPostgresPool(env.DATABASE_URL);
    try {
      await migrateDatabase(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
    checks.postgres = () => pool.query('SELECT 1');
    closers.push(() => pool.end());
    return {
      audit: new PostgresAuditLogRepository(pool),
      samlConfig: new PostgresSAMLConfigRepository(pool),
      tenants: new PostgresTenantRepository(pool),
      oidcClients: new PostgresOidcClientRepository(pool),
    };
  };

  const connectCache = async (): Promise<CacheStores> => {
    const redis = await connectRedis(buildRedisUrl());
    checks.redis = () => redis.ping();
    closers.push(() => redis.close());
    return {
      sessions: new RedisSessionRepository(redis.client),
      ephemeral: new RedisEphemeralStore(redis.client),
      redisClient: redis.client,
    };
  };

  const orMemory = async <T>(name: string, connect: () => Promise<T>, memory: () => T) => {
    try {
      return await connect();
    } catch (error) {
      if (env.NODE_ENV === 'production') {
        await close();
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`${name} no disponible (${reason}): usando memoria (solo desarrollo)`);
      return memory();
    }
  };

  const database = await orMemory<DatabaseStores>('PostgreSQL', connectDatabase, () => ({
    audit: new InMemoryAuditLogRepository(),
    samlConfig: new InMemorySAMLConfigRepository(),
    tenants: new InMemoryTenantRepository(),
    oidcClients: new InMemoryOidcClientRepository(),
  }));
  const cache = await orMemory<CacheStores>('Redis', connectCache, () => ({
    sessions: new InMemorySessionRepository(),
    ephemeral: new InMemoryEphemeralStore(),
  }));
  return { ...database, ...cache, checks, close };
}
