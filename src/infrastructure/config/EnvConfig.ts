// Validación de variables de entorno al arranque. Si falta algo o está mal
// escrito, el proceso termina con un mensaje claro antes de aceptar conexiones.

import { createPrivateKey, X509Certificate } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { z } from 'zod';

const DEV_SESSION_SECRET = 'dev-session-secret-change-me-please-32';

const flag = (byDefault: 'true' | 'false') =>
  z.enum(['true', 'false']).default(byDefault).transform((value) => value === 'true');

const envSchema = z.object({
  // Servidor
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  // Cuántos proxies hay delante (1 con Caddy, Railway o Azure), una lista de IP
  // de confianza, o "false". Un valor mayor al real permite falsificar la IP.
  TRUST_PROXY: z.string().optional(),

  // Sesión
  SESSION_SECRET: z
    .string()
    .min(32, 'SESSION_SECRET must be at least 32 characters')
    .default(DEV_SESSION_SECRET),
  SESSION_TTL: z.coerce.number().int().positive().default(86400),
  HTTPS_ONLY: flag('false'),
  SAMSITE_COOKIES: z.enum(['Strict', 'Lax']).default('Lax'),

  // PostgreSQL
  DATABASE_URL: z.string().url().optional(),
  DATABASE_POOL_SIZE: z.coerce.number().int().positive().max(100).default(10),
  DATABASE_SSL: z.enum(['true', 'false', 'no-verify']).default('false'),

  // Redis
  REDIS_URL: z.string().optional(),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  REDIS_DB: z.coerce.number().int().min(0).max(15).default(0),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_TLS: flag('false'),

  // Service Provider SAML
  SAML_SP_ENTITY_ID: z.string().url().default('https://localhost:3000'),
  SAML_SP_ACS_URL: z.string().url().default('https://localhost:3000/saml/acs'),
  SAML_SP_SLO_URL: z.string().url().default('https://localhost:3000/saml/slo'),
  // Certificado y clave: contenido (PEM o PEM en base64) o ruta a un archivo.
  SAML_SP_CERT: z.string().optional(),
  SAML_SP_KEY: z.string().optional(),
  SAML_SP_CERT_PATH: z.string().default('certificates/sp.crt'),
  SAML_SP_KEY_PATH: z.string().default('certificates/sp.key'),
  SAML_ENCRYPT_ASSERTIONS: flag('false'),
  SAML_SIGN_AUTHN_REQUESTS: flag('false'),
  CLOCK_SKEW_TOLERANCE: z.coerce.number().int().min(0).max(300).default(60),

  // Clave RSA que firma los id_token (PEM o PEM en base64)
  OIDC_SIGNING_KEY: z.string().optional(),

  // Operación
  ADMIN_API_KEY: z.string().min(24).optional(),
  METRICS_TOKEN: z.string().min(24).optional(),
  AUDIT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),

  // Facturación por uso (opcional)
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PRICE_ID: z.string().optional(),
  STRIPE_METER_EVENT_NAME: z.string().default('saml_authentication'),
});

export type EnvConfig = z.infer<typeof envSchema> & {
  spCert?: string;
  spKey?: string;
};

// Acepta un PEM tal cual o en base64, útil donde no caben saltos de línea.
export function decodePem(value: string): string {
  return value.includes('-----BEGIN') ? value : Buffer.from(value, 'base64').toString('utf-8');
}

function readPem(content: string | undefined, path: string): string | undefined {
  if (content) {
    return decodePem(content);
  }
  return existsSync(path) ? readFileSync(path, 'utf-8') : undefined;
}

export function validateEnv(source: NodeJS.ProcessEnv = process.env): EnvConfig {
  // Una variable vacía (como en .env.example) equivale a no definirla.
  const defined = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = envSchema.safeParse(defined);
  if (!result.success) {
    fail(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }

  const env = result.data;
  const spCert = readPem(env.SAML_SP_CERT, env.SAML_SP_CERT_PATH);
  const spKey = readPem(env.SAML_SP_KEY, env.SAML_SP_KEY_PATH);
  const problems: string[] = [];

  if (env.NODE_ENV === 'production') {
    // Lo que en desarrollo tiene un sustituto y en producción no puede faltar.
    const required: [string, unknown][] = [
      ['SESSION_SECRET', env.SESSION_SECRET !== DEV_SESSION_SECRET],
      ['DATABASE_URL', env.DATABASE_URL],
      ['OIDC_SIGNING_KEY', env.OIDC_SIGNING_KEY],
      ['SAML_SP_CERT', spCert],
      ['SAML_SP_KEY', spKey],
      ['TRUST_PROXY', env.TRUST_PROXY],
    ];
    for (const [name, value] of required) {
      if (!value) {
        problems.push(`${name}: required in production`);
      }
    }
  }
  if (spCert && spKey && !certificateMatchesKey(spCert, spKey)) {
    problems.push('SAML_SP_CERT: does not match SAML_SP_KEY');
  }
  if (problems.length > 0) {
    fail(problems);
  }
  return { ...env, spCert, spKey };
}

function certificateMatchesKey(cert: string, key: string): boolean {
  try {
    return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key));
  } catch {
    return false;
  }
}

function fail(problems: string[]): never {
  throw new Error(
    `Environment configuration invalid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`
  );
}
