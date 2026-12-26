// Puerto de dominio: datos de vida corta (logins en curso, códigos OIDC,
// tokens de acceso). `take` lee y borra en una sola operación atómica, que es
// lo que garantiza que un código o un login en curso se use una sola vez.

export interface IEphemeralStore {
  put(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  get<T>(key: string): Promise<T | null>;
  take<T>(key: string): Promise<T | null>;
}
