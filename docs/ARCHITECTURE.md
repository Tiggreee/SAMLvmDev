# Arquitectura

Service Provider SAML 2.0 sobre Fastify y samlify, organizado en capas. Este
documento describe el código existente; lo pendiente está en
[ENTERPRISE_CHECKLIST.md](ENTERPRISE_CHECKLIST.md).

## Flujo SP-initiated

1. `GET /saml/login?idp=<id>` construye la AuthnRequest (binding redirect) y
   guarda el identificador de la solicitud y el RelayState en la sesión y en la
   cookie firmada `saml_request`.
2. El IdP autentica y devuelve la respuesta con un POST a `/saml/acs`.
3. El ACS resuelve el IdP (parámetro, solicitud pendiente o Issuer).
4. `SAMLAdapter` valida:
   - firma de la assertion con un certificado configurado para ese IdP;
   - Issuer exacto y Audience;
   - `NotBefore` y `NotOnOrAfter` (obligatorio), con tolerancia de reloj;
   - una sola assertion con identificador;
   - `InResponseTo` igual al de la solicitud pendiente; una respuesta no
     solicitada no puede traerlo.
5. `ProcessSAMLResponse` reserva el identificador de la assertion (protección
   contra repetición), crea la sesión y anota el evento de auditoría.
6. Redirección a `/dashboard` o a la ruta local del RelayState.

El flujo IdP-initiated entra directo en el paso 2, sin solicitud pendiente.

### Por qué hay dos cookies

El POST del paso 2 llega desde otro sitio y el navegador no envía en él la cookie
de sesión (`SameSite=Lax`). `saml_request` (`SameSite=None; Secure; HttpOnly`,
firmada, 10 minutos) es la única que acompaña ese POST y ata la respuesta al
navegador que inició el login.

## Capas

```
src/
├── domain/saml/
│   ├── usecases/        InitiateSSOLogin, ProcessSAMLResponse, LogoutUser
│   ├── ports/           ISAMLValidator
│   ├── repositories/    contratos de configuración, sesión, auditoría y tenants
│   └── exceptions/
├── application/services/
│                        SSOAuthentication, SAMLMetadata, Tenant, Billing, Audit
├── infrastructure/
│   ├── saml/            SAMLAdapter (samlify)
│   ├── config/          validación de entorno y plantillas de IdP
│   ├── persistence/     PostgreSQL, Redis y almacenes en memoria
│   └── observability/   métricas Prometheus
├── interfaces/http/
│   ├── controllers/     Auth, TenantAuth, Admin, PendingSAMLRequest, RelayState
│   └── routes/
├── bootstrap.ts         servidor, cabeceras, CORS, límites y sesiones
└── main.ts              composición
```

## Persistencia

| Dato | Almacén |
|------|---------|
| Sesiones HTTP, sesiones SAML y assertions usadas | Redis |
| Auditoría, configuración de IdP y tenants | PostgreSQL |

En desarrollo, sin Redis o PostgreSQL se usa memoria. En producción el arranque
falla.

## Multi-tenant

Cada organización tiene `GET /saml/t/:slug/login` y `POST /saml/t/:slug/acs`, que
solo aceptan sus propios IdP. La administración vive en `/admin/*`, protegida por
`ADMIN_API_KEY`.

## Controles HTTP

- Cookie de sesión `HttpOnly`, `Secure` en producción, `SameSite=Lax`.
- Cabeceras con Helmet (CSP y HSTS), CORS limitado a `CORS_ORIGIN`.
- Límite de 60 peticiones por minuto; `/metrics` queda excluido.
- El RelayState solo redirige a rutas locales.

## Certificados

**SP.** Se leen al arrancar desde `SAML_SP_CERT_PATH` y `SAML_SP_KEY_PATH`.
Sustituirlos requiere reiniciar y volver a entregar el metadata a cada IdP. No
hay renovación automática.

**IdP.** El archivo de certificado admite uno o dos bloques PEM. Para rotar:

1. Descargar el certificado siguiente del IdP.
2. Añadirlo al mismo archivo, debajo del vigente, y reiniciar el servicio.
3. Activar el certificado nuevo en el IdP.
4. Retirar el anterior del archivo y reiniciar.

Con dos certificados configurados, la respuesta debe incluir en `KeyInfo` el
certificado con el que se firmó.

## Atributos

`attributeMapping` define por IdP los nombres de correo, nombre, apellido, grupos
y roles. Las plantillas usan los claims
`http://schemas.xmlsoap.org/ws/2005/05/identity/claims/*`. Si no llega el correo,
se toma el NameID.

## Observabilidad

`GET /health` y `GET /metrics` (latencia HTTP, validaciones por IdP, sesiones
activas y autenticaciones por tenant).
