# Arquitectura

## Recorrido de un login

```
Navegador        Aplicación          Gateway                     IdP
   | entrar          |                  |                         |
   |---------------->|                  |                         |
   |<-- redirige ----| /oidc/authorize  |                         |
   |----------------------------------->| guarda el login en      |
   |<-- redirige + cookie saml_flow ----| Redis (10 min)          |
   |------------------------------------------------------------->| autentica
   |<-------------- formulario con la respuesta firmada ----------|
   |---- POST /saml/t/:slug/acs ------->| valida y abre sesión    |
   |<-- redirige con código (60 s) -----|                         |
   |---------------->| código + PKCE    |                         |
   |                 |----------------->| /oidc/token             |
   |                 |<--- id_token ----|                         |
```

## Capas

| Carpeta | Responsabilidad |
|---------|-----------------|
| `src/domain` | Contratos y reglas: procesar una respuesta, identificar a la persona |
| `src/application` | Servicios: login y logout, OIDC, empresas, mantenimiento |
| `src/infrastructure` | samlify, PostgreSQL, Redis, métricas, variables de entorno |
| `src/interfaces/http` | Rutas, controladores y cookies |
| `src/main.ts` | Conecta las piezas |
| `public` | Consola de administración |
| `examples` | Demo con IdP de prueba y aplicación cliente |

Archivos por donde empezar: `SSOAuthenticationService.ts` (qué pasa en un login),
`SAMLAdapter.ts` (qué se valida) y `OidcService.ts` (qué recibe la aplicación).

## Qué se valida en una respuesta SAML

1. XML bien formado y sin DOCTYPE.
2. Firma con un certificado del IdP registrado.
3. Emisor igual al registrado y audiencia igual a la nuestra.
4. Vigencia, con la tolerancia de reloj configurada.
5. Destinatario igual a la URL donde se recibió.
6. `InResponseTo` igual a la solicitud iniciada en ese navegador, o ausente si el
   login empezó en el IdP.
7. Una sola assertion, no utilizada antes.

## Decisiones

**La base de datos es la única fuente de los IdP.** El adaptador SAML no guarda
estado: recibe la configuración en cada operación. Un cambio vale de inmediato en
todas las instancias y sobrevive a los reinicios.

**Cada empresa tiene su ACS.** El ACS general solo acepta los IdP globales. Si
aceptara los de empresa, una deshabilitada podría entrar por ahí.

**Dos cookies.** El IdP responde con un POST desde otro sitio, y el navegador no
envía en ese caso cookies `SameSite=Lax`. Por eso el login en curso usa una
cookie aparte, `SameSite=None`, que solo contiene un identificador aleatorio y
dura 10 minutos. La cookie de sesión se queda en `Lax`.

**La sesión del servidor manda.** La cookie apunta a una sesión en Redis. Al
cerrarla, o al deshabilitar la empresa, dejan de valer la cookie y los tokens.

**Identificador `sub`.** Es un hash del IdP y el NameID. El correo no basta: dos
empresas pueden declarar el mismo.

**Usos únicos con operaciones atómicas de Redis.** `GETDEL` para códigos y logins
en curso; `SET NX` para respuestas SAML. Dos peticiones simultáneas no pueden
usar el mismo valor.

**`access_token` opaco.** Se consulta en Redis, así que se invalida al instante.
Un JWT seguiría siendo válido hasta vencer.
