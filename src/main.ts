// Punto de entrada: arma la aplicación conectando cada pieza.

import 'dotenv/config';
import { createPrivateKey, generateKeyPairSync, KeyObject } from 'crypto';
import { fileURLToPath } from 'url';
import type { FastifyInstance } from 'fastify';
import { createFastifyServer } from './bootstrap';
import { decodePem, EnvConfig, validateEnv } from '@infrastructure/config/EnvConfig';
import { createEnvIdPConfig } from '@infrastructure/config/idp-configs/env-idp.config';
import { createPersistence, Persistence } from '@infrastructure/persistence/createPersistence';
import { ConfigRepositoryWithGlobals } from '@infrastructure/persistence/repositories/ConfigRepositoryWithGlobals';
import { SAMLAdapter } from '@infrastructure/saml/SAMLAdapter';
import { fetchIdPMetadata } from '@infrastructure/saml/fetchIdPMetadata';
import { idpCertificateExpiry } from '@infrastructure/observability/Metrics';
import { SSOAuthenticationService } from '@application/services/SSOAuthenticationService';
import { OidcService } from '@application/services/OidcService';
import { TenantService } from '@application/services/TenantService';
import { BillingService } from '@application/services/BillingService';
import { MaintenanceService } from '@application/services/MaintenanceService';
import { LoginFlowHandler } from '@interfaces/http/LoginFlowHandler';
import { AuthController } from '@interfaces/http/controllers/AuthController';
import { AdminController } from '@interfaces/http/controllers/AdminController';
import { authRoutes } from '@interfaces/http/routes/authRoutes';
import { tenantAuthRoutes } from '@interfaces/http/routes/tenantAuthRoutes';
import { oidcRoutes } from '@interfaces/http/routes/oidcRoutes';
import { adminRoutes } from '@interfaces/http/routes/adminRoutes';
import { consoleRoutes } from '@interfaces/http/routes/consoleRoutes';
import type { IdPConfig } from '@shared/types/saml.types';

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface BuildAppOptions {
  // IdP globales extra, para pruebas.
  additionalIdPs?: IdPConfig[];
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = validateEnv();
  const persistence = await createPersistence(env);
  try {
    return await assemble(env, persistence, options);
  } catch (error) {
    await persistence.close();
    throw error;
  }
}

async function assemble(
  env: EnvConfig,
  persistence: Persistence,
  options: BuildAppOptions
): Promise<FastifyInstance> {
  const fastify = await createFastifyServer(env, persistence);
  fastify.addHook('onClose', () => persistence.close());

  const samlAdapter = new SAMLAdapter({
    spEntityId: env.SAML_SP_ENTITY_ID,
    cert: env.spCert,
    key: env.spKey,
    clockSkewSeconds: env.CLOCK_SKEW_TOLERANCE,
    encryptAssertions: env.SAML_ENCRYPT_ASSERTIONS,
    signAuthnRequests: env.SAML_SIGN_AUTHN_REQUESTS,
  });

  const envIdP = createEnvIdPConfig();
  const globals = [...(envIdP ? [envIdP] : []), ...(options.additionalIdPs ?? [])];
  for (const config of globals) {
    try {
      samlAdapter.inspectIdP(config);
    } catch (error) {
      // Un IdP mal configurado no debe dejar sin servicio a los demás.
      fastify.log.warn({ err: error, idp: config.id }, 'IdP global inutilizable');
    }
  }
  const idpConfigs = new ConfigRepositoryWithGlobals(persistence.samlConfig, globals);
  const baseUrl = new URL(env.SAML_SP_ACS_URL).origin;

  // Servicios
  const sso = new SSOAuthenticationService(
    samlAdapter,
    idpConfigs,
    persistence.sessions,
    persistence.audit,
    persistence.tenants,
    persistence.ephemeral,
    baseUrl,
    { acsUrl: env.SAML_SP_ACS_URL, sloUrl: env.SAML_SP_SLO_URL },
    env.SESSION_TTL
  );
  const oidc = new OidcService(
    `${baseUrl}/oidc`,
    loadSigningKey(env, fastify),
    persistence.oidcClients,
    persistence.tenants,
    persistence.ephemeral,
    sso
  );
  const billing = new BillingService({
    secretKey: env.STRIPE_SECRET_KEY,
    priceId: env.STRIPE_PRICE_ID,
    meterEventName: env.STRIPE_METER_EVENT_NAME,
  });
  const tenants = new TenantService(
    persistence.tenants,
    idpConfigs,
    { inspect: (config) => samlAdapter.inspectIdP(config), fetchMetadata: fetchIdPMetadata },
    persistence.oidcClients,
    persistence.audit,
    billing
  );
  const maintenance = new MaintenanceService(
    persistence.audit,
    idpConfigs,
    (config) => samlAdapter.inspectIdP(config).certificateExpiresAt,
    (idpId, expiresAt) => idpCertificateExpiry.labels(idpId).set(expiresAt.getTime() / 1000),
    env.AUDIT_RETENTION_DAYS
  );

  // Rutas
  const flow = new LoginFlowHandler(sso, oidc, billing);
  const authController = new AuthController(sso, flow);
  await fastify.register((scope) => authRoutes(scope, authController));
  await fastify.register((scope) => tenantAuthRoutes(scope, authController, tenants), {
    prefix: '/saml',
  });
  await fastify.register((scope) => oidcRoutes(scope, oidc, sso, tenants, flow), {
    prefix: '/oidc',
  });
  await fastify.register((scope) => adminRoutes(scope, new AdminController(tenants)), {
    prefix: '/admin',
  });
  await fastify.register(consoleRoutes, { prefix: '/admin/console' });

  scheduleMaintenance(fastify, maintenance);
  return fastify;
}

function loadSigningKey(env: EnvConfig, fastify: FastifyInstance): KeyObject {
  if (env.OIDC_SIGNING_KEY) {
    return createPrivateKey(decodePem(env.OIDC_SIGNING_KEY));
  }
  fastify.log.warn('OIDC_SIGNING_KEY no definida: clave temporal, cambia en cada reinicio');
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
}

// Al arrancar y una vez al día. Repetirla en varias instancias es inofensivo.
function scheduleMaintenance(fastify: FastifyInstance, maintenance: MaintenanceService): void {
  const run = async () => {
    try {
      const report = await maintenance.run();
      const level = report.expiringCertificates.length > 0 ? 'warn' : 'info';
      fastify.log[level](report, 'Maintenance finished');
    } catch (error) {
      fastify.log.error({ err: error }, 'Maintenance failed');
    }
  };
  let timer: NodeJS.Timeout | undefined;
  fastify.addHook('onReady', async () => {
    await run();
    timer = setInterval(() => void run(), MAINTENANCE_INTERVAL_MS);
    timer.unref();
  });
  fastify.addHook('onClose', async () => clearInterval(timer));
}

async function start(): Promise<void> {
  try {
    const fastify = await buildApp();
    // Al desplegar, la plataforma envía SIGTERM: se terminan las peticiones en
    // curso y se cierran las conexiones antes de salir.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => void fastify.close().then(() => process.exit(0)));
    }
    const env = validateEnv();
    await fastify.listen({ port: env.PORT, host: env.HOST });
  } catch (error) {
    console.error('Failed to start server:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void start();
}
