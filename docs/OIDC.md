# Integrar una aplicación con OpenID Connect

La aplicación usa cualquier librería OpenID Connect. No necesita saber nada de
SAML ni de qué proveedor usa cada empresa.

## Datos que entrega la consola

| Dato | Ejemplo |
|------|---------|
| `issuer` | `https://sso.example.com/oidc` |
| `client_id` | Identifica a la aplicación y a la empresa |
| `client_secret` | Se muestra una sola vez |

Cada `client_id` pertenece a una empresa. Una aplicación con varias empresas usa
un cliente por cada una, y elige cuál según el dominio del correo o el subdominio.

## Requisitos

- Flujo Authorization Code con PKCE `S256`. No hay flujo implícito ni
  `refresh_token`.
- `redirect_uri` idéntica a una registrada. HTTPS, salvo `localhost`.
- El `client_secret` se guarda en el servidor. Una aplicación que solo corre en
  el navegador o en el teléfono no debe usarlo.

## Ejemplo (Node.js, `openid-client` 6)

```js
import * as oidc from 'openid-client';

const config = await oidc.discovery(new URL(ISSUER), CLIENT_ID, CLIENT_SECRET);

// Al entrar: guardar verifier, state y nonce en la sesión de la aplicación.
const verifier = oidc.randomPKCECodeVerifier();
const url = oidc.buildAuthorizationUrl(config, {
  redirect_uri: CALLBACK,
  scope: 'openid email profile groups',
  code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
  code_challenge_method: 'S256',
  state, nonce,
});

// En el callback:
const tokens = await oidc.authorizationCodeGrant(config, new URL(currentUrl), {
  pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce,
});
const { sub, email, groups } = tokens.claims();
```

La versión completa y ejecutable está en `examples/demo.ts`.

## Datos de la persona

| Claim | Scope | Significado |
|-------|-------|-------------|
| `sub` | `openid` | Identificador estable. Usarlo como llave, no el correo |
| `tenant` | `openid` | Empresa a la que pertenece |
| `email` | `email` | Correo que declara el IdP |
| `name`, `given_name`, `family_name` | `profile` | Si el IdP los envía |
| `groups`, `roles` | `groups` | Si el IdP los envía |

El correo lo declara el IdP de cada empresa. No uses solo el correo para unir una
cuenta existente: una empresa podría declarar el correo de otra. Usa `sub`, o
comprueba que el dominio pertenece a esa empresa.

## Vigencias

- Código: 60 segundos, un solo uso.
- `id_token` y `access_token`: 10 minutos. El `access_token` deja de servir antes
  si se cierra la sesión o se deshabilita la empresa.

## Cerrar sesión

Redirige a `end_session_endpoint` con `id_token_hint` y un
`post_logout_redirect_uri` registrado. El gateway cierra su sesión, la del IdP si
este lo admite, y regresa a la aplicación.

Si el cierre empieza en el IdP, el gateway cierra sus sesiones, pero no avisa a
la aplicación (no implementa back-channel logout). Una aplicación que necesite
enterarse debe consultar `userinfo` o usar sesiones cortas.
