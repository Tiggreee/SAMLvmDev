# Gateway SAML 2.0 y OpenID Connect

Permite que una aplicación acepte el inicio de sesión corporativo de sus
clientes (Okta, Entra ID, Google Workspace u otro proveedor SAML) sin implementar
SAML. El gateway habla SAML con el proveedor de cada empresa y entrega a la
aplicación un inicio de sesión OpenID Connect estándar.

```
Aplicación  --OpenID Connect-->  Gateway  --SAML 2.0-->  IdP de la empresa
```

## Alcance

- Service Provider SAML 2.0: login iniciado en la aplicación o en el IdP, y
  cierre de sesión en ambos sentidos.
- Proveedor OpenID Connect: Authorization Code con PKCE (S256).
- Multiempresa: cada una con sus IdP, sus aplicaciones y sus propias rutas.
- Consola de administración en `/admin/console`.
- Auditoría en PostgreSQL, sesiones en Redis y métricas Prometheus.
- Medición de uso por empresa y facturación opcional con Stripe.

Estado y límites conocidos: [docs/ENTERPRISE_CHECKLIST.md](docs/ENTERPRISE_CHECKLIST.md).

## Ver la demo

Requiere Node.js 24 y `openssl`. No necesita base de datos ni cuentas externas.

```bash
npm install
npm run demo
```

Abre `http://localhost:5000`. Levanta el gateway, un IdP de prueba y una
aplicación que inicia sesión con una librería OpenID Connect estándar
(`examples/`). La clave de la consola aparece en la terminal.

## Desarrollo

```bash
npm install
cp .env.example .env
npm run generate:certs
npm run dev
```

Sin PostgreSQL ni Redis se usa memoria y los datos se pierden al reiniciar. En
producción ambos son obligatorios.

| Comando | Qué hace |
|---------|----------|
| `npm test` | Pruebas; las de `tests/live` se omiten sin servicios reales |
| `npm run test:live` | PostgreSQL y Redis reales (`TEST_DATABASE_URL`, `TEST_REDIS_URL`; vacía la base) |
| `npm run typecheck` / `npm run lint` | Tipos y estilo |
| `npm run prod:gate` | Compuerta previa a producción |
| `npm run generate:secrets` | Secretos nuevos con formato de `.env` |

## Rutas

| Ruta | Uso |
|------|-----|
| `/saml/t/:slug/metadata` `login` `acs` `slo` | SAML de cada empresa |
| `/saml/metadata` `login` `acs` `slo` `status` | IdP global definido por entorno |
| `/oidc/.well-known/openid-configuration` | Descubrimiento OpenID Connect |
| `/admin/console` | Consola de administración |
| `/admin/tenants...` | API de administración (`x-admin-key` o sesión) |
| `/health`, `/ready` | El proceso vive; además PostgreSQL y Redis responden |
| `/metrics` | Prometheus; en producción exige `METRICS_TOKEN` |

`/auth/saml/*` se conserva como alias en desuso de `/saml/*`.

## Conectar una empresa

1. En la consola, agrega la empresa y entrega a su área de sistemas los datos
   del paso 1: Entity ID, ACS y metadata.
2. Registra la metadata de su IdP, por URL o pegando el XML.
3. Conecta la aplicación y guarda el `client_secret`, que se muestra una vez.

Guía para la empresa: [docs/saml-integration-guide.md](docs/saml-integration-guide.md).
Guía para la aplicación: [docs/OIDC.md](docs/OIDC.md).

## Documentación

| Documento | Contenido |
|-----------|-----------|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Diseño, decisiones y validaciones |
| [OIDC.md](docs/OIDC.md) | Integrar una aplicación |
| [saml-integration-guide.md](docs/saml-integration-guide.md) | Configurar el IdP |
| [OPERATIONS.md](docs/OPERATIONS.md) | Despliegue, respaldo, rotación e incidentes |
| [ENTERPRISE_CHECKLIST.md](docs/ENTERPRISE_CHECKLIST.md) | Qué cumple y qué no |

## Reglas de arquitectura

- El dominio (`src/domain`) no importa infraestructura ni librerías HTTP.
- La configuración de los IdP vive en la base de datos, nunca en memoria.
- Los cambios de esquema se agregan como migración; no se edita una publicada.
- No crear rutas fuera de `/saml/*`, `/oidc/*` y `/admin/*` sin autorización.
- No introducir dependencias ajenas a HTTP, seguridad, identidad o persistencia.

## Dominios y subdominios

Arquitectura de subdominios sobre `tigrelabs.xyz`. Separa la superficie de
producto (el gateway SAML) de las superficies legales y operativas, de modo que
cada documento de cumplimiento tenga una URL estable y citable.

| Subdominio | Propósito | Destino |
|------------|-----------|---------|
| `sso.tigrelabs.xyz` | Gateway SAML (ACS, metadata, login, SLO). Superficie del producto. | Railway (app) |
| `privacy.tigrelabs.xyz` | Aviso de Privacidad (MX) / Privacy Policy (UE/EEUU). | Sitio estático |
| `legal.tigrelabs.xyz` | Hub legal: Términos, DPA, Política de Cookies, sub-encargados. | Sitio estático |
| `trust.tigrelabs.xyz` | Trust Center: postura de seguridad, sub-procesadores. | Sitio estático |
| `status.tigrelabs.xyz` | Estado del servicio y disponibilidad (transparencia de SLA). | Página de estado |
| `docs.tigrelabs.xyz` | Documentación de integración. | Sitio estático |

Notas:
- El gateway (`sso`) es la única superficie que procesa datos personales.
- Los subdominios legales sirven contenido estático; pueden alojarse aparte del
  runtime del gateway para reducir su superficie de ataque.
- El registro DNS del gateway es un `CNAME` al dominio que entrega Railway al
  añadir el dominio personalizado (ver Despliegue → Railway).

## Cumplimiento y aspectos legales

El gateway actúa como **encargado del tratamiento** (data processor): procesa
atributos de identidad (correo, nombre, identificadores del IdP) por cuenta de la
organización cliente, que es la **responsable** (data controller). Esta sección
es un mapa de referencia; no sustituye asesoría legal.

Regímenes aplicables según la ubicación de los titulares de los datos:

- **México — Ley Federal de Protección de Datos Personales en Posesión de los
  Particulares** (marco vigente tras la reforma de 2025). Exige **Aviso de
  Privacidad**, base de licitud/consentimiento y derechos **ARCO** (Acceso,
  Rectificación, Cancelación, Oposición).
- **Unión Europea — GDPR**. Exige base de licitud, **Acuerdo de Encargo (DPA)**
  con el responsable, derechos del titular, lista de sub-encargados, contacto de
  privacidad y notificación de brechas (72 h).
- **California — CCPA/CPRA**. Derechos del consumidor y transparencia sobre
  compartición de datos.
- **SOC 2 e ISO/IEC 27001** — el proyecto no tiene ninguna de estas
  certificaciones. Requieren una auditoría externa.

Documentos legales mínimos a publicar (en los subdominios anteriores):
- Aviso de Privacidad / Privacy Policy (`privacy`).
- Términos del Servicio y Data Processing Agreement (`legal`).
- Política de Cookies y lista de sub-encargados (`legal` / `trust`).

## Licencia

Copyright (c) 2026 Tigre Labs. Todos los derechos reservados. El código público está disponible solo para consulta; ver [LICENSE](LICENSE).
