# Operación

## Variables obligatorias en producción

El proceso no arranca si falta alguna: `DATABASE_URL`, `SESSION_SECRET`,
`OIDC_SIGNING_KEY`, `TRUST_PROXY`, y certificado y clave del SP
(`SAML_SP_CERT`/`SAML_SP_KEY`, o archivos). También necesita Redis. El resto está
descrito en `.env.example`.

`TRUST_PROXY` es la cantidad de proxies propios delante de la app. Con un valor
de más, un cliente puede falsificar su IP; con uno de menos, todos comparten la
del proxy y el límite de peticiones los afecta juntos. Para comprobarlo, haz una
petición y revisa que el campo `ip` del registro sea tu IP pública.

## Despliegue con docker compose

```bash
cp .env.example .env        # PUBLIC_DOMAIN con DNS apuntando al servidor
npm run -s generate:secrets # copiar los valores a .env
npm run generate:certs
docker compose up -d --build
curl https://$PUBLIC_DOMAIN/ready
```

La clave `certificates/sp.key` debe poder leerla el usuario 1000 del contenedor.

## Despliegue en Railway

1. Desplegar el repositorio; `railway.json` usa el `Dockerfile` y `/ready`.
2. Agregar PostgreSQL y Redis y referenciar `DATABASE_URL` y `REDIS_URL`.
3. Definir las variables obligatorias, `SAML_SP_ENTITY_ID`, `SAML_SP_ACS_URL` y
   `SAML_SP_SLO_URL` con el dominio público, y `ADMIN_API_KEY`. El certificado va
   en `SAML_SP_CERT` y `SAML_SP_KEY`, en base64.
4. Agregar el dominio propio y crear el `CNAME` que indique Railway.

## Despliegue en Azure

`infra/deploy.sh` crea todos los recursos en Container Apps. La versión actual del
script no se ha ejecutado contra una suscripción real: revisarla en una de prueba.

## Migraciones

Se aplican solas al arrancar, con un candado para que varias instancias no
choquen. Son compatibles con una base de la versión anterior, con una excepción:
los IdP de empresa guardados antes no registraban a qué empresa pertenecían. Se
ignoran por seguridad y hay que darlos de alta otra vez en la consola.

## Respaldo y restauración

```bash
./scripts/backup.sh /ruta/segura

docker compose stop app
docker compose exec -T postgres pg_restore -U saml -d saml_sso \
  --clean --if-exists --single-transaction < archivo.dump
docker compose start app
```

Programa el respaldo y guarda una copia fuera del servidor. Respalda aparte `.env`
y `certificates/`. Redis no se respalda: si se pierde, las personas vuelven a
iniciar sesión.

## Monitoreo

| Señal | Qué significa |
|-------|---------------|
| `/ready` distinto de 200 | PostgreSQL o Redis no responde |
| `saml_validation_total{result="failure"}` sube | IdP mal configurado, certificado cambiado o ataque |
| `saml_idp_certificate_expiry_timestamp_seconds` a menos de 30 días | Pedir a la empresa su metadata nueva |
| `saml_http_request_duration_seconds` | Latencia por ruta |

Una vez al día, y al arrancar, se borran los registros de auditoría con más de
`AUDIT_RETENTION_DAYS` días y se avisa en el registro de los certificados por
vencer.

## Rotaciones

- **Certificado de un IdP**: en la consola, guardar la metadata nueva con el
  mismo identificador. Si trae los dos certificados, no hay interrupción.
- **Certificado del SP**: generar otro, desplegar y entregar la metadata nueva a
  las empresas. Afecta a las que cifran assertions o verifican nuestras firmas;
  coordinar el cambio con ellas.
- **`OIDC_SIGNING_KEY`**: al cambiarla, los `id_token` ya emitidos dejan de
  verificarse. Duran 10 minutos; las librerías descargan la clave nueva solas.
- **`SESSION_SECRET`**: cierra todas las sesiones.
- **`ADMIN_API_KEY`**: las sesiones de consola abiertas siguen vigentes. Para
  cerrarlas, cambiar también `SESSION_SECRET`.

## Incidentes

| Situación | Acción |
|-----------|--------|
| Cortar el acceso a una empresa | Consola, "Cerrar acceso". Efecto inmediato en todas las instancias |
| IdP de una empresa comprometido | Quitar el proveedor. Sus sesiones dejan de valer |
| `client_secret` filtrado | Quitar la aplicación y conectarla de nuevo |
| Clave de administración filtrada | Cambiar `ADMIN_API_KEY` y `SESSION_SECRET`; revisar `CONFIG_UPDATED` en auditoría |

```sql
SELECT timestamp, event_type, user_id, idp_name, ip_address, error_message, details
FROM audit_logs ORDER BY timestamp DESC LIMIT 50;
```

## Errores frecuentes de login

| Mensaje | Causa |
|---------|-------|
| `Invalid audience` | El Entity ID en el IdP no es `SAML_SP_ENTITY_ID` |
| `Invalid recipient` | El ACS en el IdP no es el de la empresa (`/saml/t/:slug/acs`) |
| `FAILED_TO_VERIFY_SIGNATURE` | El IdP cambió de certificado: cargar su metadata nueva |
| `ERR_SUBJECT_UNCONFIRMED` | Reloj desfasado: revisar NTP |
| `Login expired` | Pasaron más de 10 minutos en el IdP, o se reenvió el formulario |
| `Unexpected InResponseTo` | El navegador no conservó la cookie `saml_flow`: ¿sitio sin HTTPS? |
