# Qué cumple y qué no

Cada punto marcado como cumplido tiene una prueba automatizada o una comprobación
descrita. Lo demás se declara como pendiente.

## Cumplido

| Control | Evidencia |
|---------|-----------|
| Firma, emisor, audiencia exacta, destinatario y vigencia de la respuesta SAML | `tests/e2e/tenant-login.e2e.test.ts` |
| Una respuesta SAML se acepta una sola vez, también entre instancias | `tests/live/persistence.test.ts` |
| La respuesta corresponde al login iniciado en ese navegador | `tests/e2e/tenant-login.e2e.test.ts`, `tests/e2e/acs-http.e2e.test.ts` |
| Una empresa deshabilitada o borrada no entra por ninguna ruta | `tests/e2e/tenant-login.e2e.test.ts` |
| Una empresa no puede usar ni reemplazar el IdP de otra | `tests/e2e/admin-security.e2e.test.ts` |
| Assertions cifradas y solicitudes de login firmadas (opcionales) | `tests/e2e/operations.e2e.test.ts` |
| Cierre de sesión en ambos sentidos, con firma obligatoria | `tests/e2e/logout.e2e.test.ts` |
| OpenID Connect con PKCE, código de un solo uso y destino exacto | `tests/e2e/oidc.e2e.test.ts` |
| Sesión nueva al autenticar; cookies HttpOnly, Secure en producción y SameSite | `tests/e2e/tenant-login.e2e.test.ts` |
| Descarga de metadata sin acceso a la red interna | `tests/e2e/admin-security.e2e.test.ts` |
| Auditoría de logins, cierres y cambios, con retención configurable | `tests/e2e/operations.e2e.test.ts` |
| Aviso de certificados de IdP por vencer | `tests/e2e/operations.e2e.test.ts` |
| Sin errores internos ni métricas expuestos en producción | `tests/e2e/operations.e2e.test.ts` |
| Respaldo y restauración | Ensayo manual con docker compose; ver `OPERATIONS.md` |

## Pendiente

- **Prueba con un IdP comercial.** Todo se ha probado con un IdP de prueba. Falta
  un login real con Okta y con Entra ID.
- **Revisión de seguridad externa** o prueba de penetración.
- **Prueba de carga.** No hay cifras de capacidad.
- **Alta disponibilidad.** La app admite varias instancias; PostgreSQL y Redis
  dependen del proveedor. No hay compromiso de disponibilidad.
- **Cuentas de administrador.** Hay una sola clave compartida: la auditoría no
  distingue quién hizo un cambio.
- **Rotación automática** del certificado del SP y de la clave OIDC.
- **Límite de peticiones compartido** entre instancias; hoy cada una cuenta por
  separado.
- **SCIM** (alta y baja automática de personas) y back-channel logout.
- **MFA propio.** Se delega en el IdP de cada empresa.

## Limitaciones de protocolo

- La descarga de metadata comprueba la dirección antes de conectar. Un DNS que
  cambie su respuesta entre ambos pasos podría evadirla; la ruta solo está
  disponible para administradores.
- Solo se admite HTTP-Redirect para iniciar login y logout, y HTTP-POST para
  recibir la respuesta.

## Certificaciones

Ninguna. SOC 2, ISO 27001, HIPAA y FedRAMP requieren auditorías que no se han
hecho. El cumplimiento de privacidad (LFPDPPP, GDPR) depende además de contratos
y avisos que no forman parte del código.
