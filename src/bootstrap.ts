// Configuración Fastify: seguridad, sesión, errores y sondas.

import Fastify, { FastifyInstance, FastifyError } from 'fastify';
import fastifyHelmet from '@fastify/helmet';
import fastifyCors from '@fastify/cors';
import fastifyFormbody from '@fastify/formbody';
import fastifySession from '@fastify/session';
import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import RedisStore from 'connect-redis';
import { registry, httpRequestDuration } from '@infrastructure/observability/Metrics';
import type { EnvConfig } from '@infrastructure/config/EnvConfig';
import type { Persistence } from '@infrastructure/persistence/createPersistence';
import { safeEqual } from '@interfaces/http/safeEqual';

type TrustProxy = false | string | ((address: string, hop: number) => boolean);

export function parseTrustProxy(value?: string): TrustProxy {
  if (!value || value === 'false') {
    return false;
  }
  // Un número indica cuántos saltos, contando desde aquí, son proxies propios.
  return /^\d+$/.test(value) ? (_address, hop) => hop < Number(value) : value;
}

export async function createFastifyServer(
  env: EnvConfig,
  persistence: Pick<Persistence, 'redisClient' | 'checks'>
): Promise<FastifyInstance> {
  const isProduction = env.NODE_ENV === 'production';

  const fastify = Fastify({
    // La IP del cliente decide el límite de peticiones y queda en auditoría.
    // Confiar en X-Forwarded-For sin un proxy delante permitiría inventarla.
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    logger: {
      level: env.LOG_LEVEL,
      // Sin query string: lleva códigos, tokens y mensajes SAML.
      serializers: {
        req: (request) => ({
          method: request.method,
          url: request.url.split('?')[0],
          ip: request.ip,
        }),
      },
      // JSON en producción (lo leen los agregadores); legible en desarrollo.
      ...(isProduction
        ? {}
        : {
            transport: {
              target: 'pino-pretty',
              options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
            },
          }),
    },
  });

  await fastify.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        // Sin TLS local, esta directiva rompería la consola en desarrollo.
        upgradeInsecureRequests: isProduction ? [] : null,
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  });

  await fastify.register(fastifyCors, {
    origin: env.CORS_ORIGIN.split(','),
    credentials: true,
  });

  // El IdP entrega la respuesta SAML con un POST form-urlencoded.
  await fastify.register(fastifyFormbody);

  // Límite por IP. Es holgado porque una oficina entera suele compartir una; las
  // rutas sensibles (login de administración) definen uno más estricto.
  await fastify.register(fastifyRateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    errorResponseBuilder: (_request, context) => ({
      error: 'TooManyRequests',
      message: `Rate limit exceeded. Retry after ${Math.ceil(context.ttl / 1000)} seconds.`,
      statusCode: 429,
    }),
  });

  await fastify.register(fastifyCookie);
  await fastify.register(fastifySession, {
    ...(persistence.redisClient
      ? { store: new RedisStore({ client: persistence.redisClient, prefix: 'session:' }) }
      : {}),
    secret: env.SESSION_SECRET,
    // Solo se crea sesión cuando alguien se autentica.
    saveUninitialized: false,
    cookie: {
      maxAge: env.SESSION_TTL * 1000,
      secure: isProduction || env.HTTPS_ONLY,
      httpOnly: true,
      sameSite: env.SAMSITE_COOKIES === 'Strict' ? 'strict' : 'lax',
    },
  });

  fastify.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode || 500;
    request.log[statusCode >= 500 ? 'error' : 'info']({ err: error }, 'Request failed');
    // El detalle de un fallo interno queda en el registro, no en la respuesta.
    const internal = statusCode >= 500 && isProduction;
    return reply.status(statusCode).send({
      error: internal ? 'InternalServerError' : error.name || 'InternalServerError',
      message: internal ? 'Unexpected error' : error.message,
      statusCode,
    });
  });

  const unlimited = { config: { rateLimit: false } };

  // /health: el proceso vive. /ready: además puede atender (base y Redis).
  fastify.get('/health', unlimited, async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  fastify.get('/ready', unlimited, async (request, reply) => {
    const entries = await Promise.all(
      Object.entries(persistence.checks).map(async ([name, check]) => {
        try {
          await withTimeout(check(), 2000);
          return [name, 'ok'];
        } catch (error) {
          request.log.error({ err: error }, `${name} is not ready`);
          return [name, 'unavailable'];
        }
      })
    );
    const ready = entries.every(([, state]) => state === 'ok');
    return reply
      .status(ready ? 200 : 503)
      .send({ status: ready ? 'ok' : 'unavailable', checks: Object.fromEntries(entries) });
  });

  // Las métricas revelan nombres de clientes y volumen: en producción solo se
  // publican con token.
  fastify.get('/metrics', unlimited, async (request, reply) => {
    if (!env.METRICS_TOKEN && isProduction) {
      return reply.status(404).send({ error: 'Not found', message: 'METRICS_TOKEN is not set' });
    }
    const provided = request.headers.authorization ?? '';
    if (env.METRICS_TOKEN && !safeEqual(provided, `Bearer ${env.METRICS_TOKEN}`)) {
      return reply.status(401).header('WWW-Authenticate', 'Bearer').send({ error: 'Unauthorized' });
    }
    return reply.header('Content-Type', registry.contentType).send(await registry.metrics());
  });

  fastify.addHook('onResponse', async (request, reply) => {
    // Rutas inexistentes bajo una sola etiqueta: con la URL cruda, cualquiera
    // podría crear series de métricas sin límite.
    const route = request.routeOptions?.url || 'unmatched';
    httpRequestDuration
      .labels(request.method, route, String(reply.statusCode))
      .observe(reply.elapsedTime / 1000);
  });

  return fastify;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No response in ${ms} ms`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
