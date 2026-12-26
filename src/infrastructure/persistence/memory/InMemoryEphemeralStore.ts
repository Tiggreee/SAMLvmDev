import { IEphemeralStore } from '@domain/saml/ports/IEphemeralStore';

// Solo desarrollo y pruebas. Serializa a JSON para comportarse como Redis.
export class InMemoryEphemeralStore implements IEphemeralStore {
  private readonly entries = new Map<string, { raw: string; expiresAt: number }>();

  async put(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      raw: JSON.stringify(value),
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return JSON.parse(entry.raw) as T;
  }

  async take<T>(key: string): Promise<T | null> {
    const value = await this.get<T>(key);
    this.entries.delete(key);
    return value;
  }
}
