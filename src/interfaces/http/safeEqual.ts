import { createHash, timingSafeEqual } from 'crypto';

// Compara secretos sin revelar, por el tiempo de respuesta, en qué difieren.
// Se comparan sus hashes para que el largo tampoco se filtre.
export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}
