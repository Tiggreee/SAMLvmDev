# Checklist de cumplimiento

`[x]` significa que existe en el código de este repositorio. `[ ]` es trabajo
pendiente. Ninguna casilla equivale a una auditoría o certificación externa.

## Seguridad

### Autenticación y autorización
- [x] Web Browser SSO iniciado por el SP y por el IdP
- [ ] Conformidad SAML 2.0 (OASIS) verificada por un tercero
- [x] Validación de la firma XML de la assertion
- [x] El certificado de la firma coincide con uno configurado
- [x] Issuer exacto
- [x] Audience
- [x] `NotBefore` y `NotOnOrAfter`
- [x] Tolerancia de reloj (60 s por defecto, de 0 a 300)
- [x] Protección contra repetición de assertions
- [x] `InResponseTo` atado al navegador que inició el login
- [ ] Rechazo de assertions antiguas por `IssueInstant`
- [ ] Validación explícita del NameID

### Cifrado e integridad
- [x] TLS en el proxy inverso o la plataforma, con HSTS
- [ ] Cifrado de assertions (opcional con `SAML_ENCRYPT_ASSERTIONS`, sin prueba automatizada)
- [ ] Firma de AuthnRequests (opcional con `SAML_SIGN_AUTHN_REQUESTS`, sin prueba automatizada)
- [x] Certificados RSA 2048 en el script de generación
- [x] SHA-256 como algoritmo de firma de las solicitudes
- [ ] Rechazo de respuestas firmadas con algoritmos débiles

### Sesiones
- [x] Sesiones en Redis
- [x] Sin almacén en memoria en producción
- [x] Cookies `HttpOnly`
- [x] Cookies `Secure` en producción
- [x] `SameSite=Lax` en la sesión (`Strict` configurable)
- [x] TTL configurable (24 h por defecto) con renovación deslizante
- [x] Invalidación en logout
- [ ] Regeneración del identificador de sesión al autenticar
- [ ] Detección de sesiones duplicadas
- [ ] Single Logout hacia el IdP

### Certificados
- [x] Claves privadas fuera de git
- [ ] Claves privadas en un gestor de secretos
- [x] Dos certificados de firma del IdP a la vez (rotación manual)
- [ ] Rotación automática del certificado del SP
- [ ] Respaldo de certificados anteriores
- [ ] Validación de vencimiento antes de usar
- [ ] Alertas de vencimiento próximo
- [ ] Recarga sin reinicio

## Auditoría y cumplimiento

### Registro
- [x] Cada intento de login, con éxito o fallo
- [x] Usuario, fecha, IP, User-Agent e IdP
- [x] Razón del fallo
- [ ] Cambios de configuración y de certificados

### Retención y consulta
- [ ] Política de retención (hoy no se borra nada de forma programada)
- [x] Búsqueda por usuario, fecha y tipo de evento en el repositorio (sin endpoint)
- [ ] Exportación para análisis forense
- [ ] Integración con SIEM

### Marcos normativos
- [ ] SOC 2 Type II
- [ ] GDPR
- [ ] HIPAA
- [ ] FedRAMP
- [ ] ISO 27001
- [ ] NIST 800-53

## Protocolo SAML

### Response
- [ ] Exigir firma del mensaje Response (hoy se exige la de la assertion)
- [x] Firma de la assertion
- [x] Issuer del IdP
- [ ] `Recipient` y `Destination`
- [x] Audiencia
- [x] Periodo de validez
- [ ] Método de confirmación del sujeto

### Atributos
- [x] Extracción desde la assertion validada
- [ ] Rechazo cuando falta un atributo obligatorio
- [x] Mapeo configurable por IdP
- [x] Atributos multivalor (grupos y roles)
- [ ] Saneamiento de valores

## Certificados del SP

- [ ] Generación automática al arrancar (hoy: `npm run generate:certs`)
- [x] Autofirmados para desarrollo, con vigencia configurable (825 días por defecto)
- [ ] Certificado emitido por una CA en producción
- [x] Publicado en el metadata, sin autenticación
- [ ] Renovación programada sin interrupción

## Multi-IdP

- [x] Varios IdP a la vez, cada uno con su certificado y su mapeo
- [x] Habilitar y deshabilitar por tenant
- [ ] Habilitar y deshabilitar un IdP individual sin reinicio

### Plantillas incluidas (sin verificar contra cada proveedor)
- [x] Azure AD / Entra ID
- [x] Okta
- [x] Google Workspace
- [x] OneLogin
- [x] PingIdentity
- [x] Cualquier otro IdP por variables de entorno

### Metadata del IdP
- [x] Carga desde archivo o contenido
- [ ] Carga desde URL, con caché y actualización periódica
- [ ] Validación de la firma del metadata

## Operación

- [x] Sesiones en Redis
- [x] Metadata del SP generado una sola vez
- [x] Límite de 1 MiB por petición (valor por defecto de Fastify)
- [x] Health check
- [x] Métricas de autenticación
- [ ] Alertas de fallos, fuerza bruta y certificados

## Endpoints

- [x] `GET /saml/login?idp=<id>`
- [x] `POST /saml/acs`
- [x] `GET /saml/metadata`
- [x] `POST /saml/slo` (cierra la sesión del SP)
- [x] `GET /saml/login-options`
- [x] `GET /saml/status`

## Documentación

- [x] Guía de integración y pasos por IdP
- [x] Mapeo de atributos
- [x] Arquitectura y despliegue
- [x] Rotación del certificado del IdP
- [x] Resolución de problemas
- [x] Lista de endpoints
- [ ] SLA y soporte
- [ ] Respaldo y recuperación
- [ ] Monitoreo y alertas
- [ ] Guía de seguridad

## Pruebas

- [ ] Unitarias por caso de uso
- [x] Integración
- [x] E2E con varios IdP y tenants
- [x] Seguridad: firma, InResponseTo, RelayState y repetición
- [ ] Rendimiento y carga
- [ ] Prueba de penetración

## Objetivos de servicio (sin medición todavía)

- [ ] 99.9 % de disponibilidad
- [ ] Validación por debajo de 500 ms
- [ ] 1000 usuarios concurrentes
