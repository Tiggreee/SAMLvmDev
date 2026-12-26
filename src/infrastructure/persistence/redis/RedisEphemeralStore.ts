import { IEphemeralStore } from '@domain/saml/ports/IEphemeralStore';
import { RedisClientLike } from './RedisClient';

const PREFIX = 'saml:tmp:';

export class RedisEphemeralStore implements IEphemeralStore {
  constructor(private readonly redis: RedisClientLike) {}

  async put(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.redis.set(PREFIX + key, JSON.stringify(value), { EX: ttlSeconds });
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  // GETDEL es atómico: dos peticiones simultáneas no pueden obtener el valor.
  async take<T>(key: string): Promise<T | null> {
    const raw = await this.redis.getDel(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : null;
  }
}
