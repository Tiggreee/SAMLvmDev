# Quick Start

Puesta en marcha del Service Provider SAML en local.

### Paso 1: Instalación de Dependencias

```bash
cd SAMLvmDev

# Instalar dependencias
npm install

# (Esto descarga: Fastify, SAML libraries, Redis client, tipos, etc.)
```

### Paso 2: Generar Certificados SP

```bash
# Para desarrollo (self-signed):
mkdir -p certificates
npm run generate:certs

# Para producción:
# Obtener certificado válido de CA y colocar en:
# - certificates/sp.crt
# - certificates/sp.key
```

### Paso 3: Configurar Variables de Entorno

```bash
# Mínimo necesario (plantilla completa en .env.example):
cat > .env << 'EOF'
NODE_ENV=development
PORT=3000
PROTOCOL=http
SAML_SP_ENTITY_ID=http://localhost:3000
SAML_SP_ACS_URL=http://localhost:3000/saml/acs
REDIS_HOST=localhost
REDIS_PORT=6379
SESSION_SECRET=desarrollo-local-cambiar-en-produccion
CLOCK_SKEW_TOLERANCE=60
EOF
```

### Paso 4: Iniciar Redis

```bash
# Opción A: Docker
docker run -d -p 6379:6379 redis:7-alpine

# Opción B: Instalado localmente
redis-server

# Opción C: docker-compose (con DB incluida)
docker-compose up -d redis postgres
```

### Paso 5: Iniciar Servidor

```bash
npm run dev

# Output esperado:
# INFO: Server running at http://localhost:3000
```

Endpoints disponibles:
- `GET /saml/metadata` - Metadata SAML del SP
- `GET /saml/login-options` - IdP disponibles
- `GET /health` - Health check

---

## Integrar el primer IdP (Azure AD)

1. Azure Portal → Enterprise applications → New application → Create your own
   application → Single sign-on → SAML.
2. Basic SAML Configuration:
   - Identifier: `http://localhost:3000`
   - Reply URL: `http://localhost:3000/saml/acs`
   - Sign-on URL: `http://localhost:3000/saml/login?idp=azure-ad`
3. Descargar "Certificate (Base64)" y guardarlo como
   `./certificates/idp-public-certs/azure-ad.crt`.
4. Añadir a `.env`:
   ```
   AZURE_AD_TENANT_ID=xxxxx-xxxxx-xxxxx
   AZURE_AD_APP_ID=xxxxx-xxxxx-xxxxx
   ```
5. Reiniciar y abrir `http://localhost:3000/saml/login?idp=azure-ad`.

---

## Testing rápido (sin IdP real)

```bash
npm test
```

Las pruebas levantan un IdP de prueba que firma respuestas reales.

---

## Documentación

| Necesitas | Ir a |
|-----------|------|
| Cómo funciona SAML | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Integrar otro IdP | [README.md](README.md) |
| Deploy a producción | [README.md](README.md) |

---

## Verificar que todo funciona

```bash
# 1. Verificar que el servidor está corriendo
curl http://localhost:3000/health

# 2. Obtener metadata SP
curl http://localhost:3000/saml/metadata

# 3. Listar IdP disponibles
curl http://localhost:3000/saml/login-options

# 4. Los logs salen por la consola del servidor
```

---

## Troubleshooting

| Problema | Solución |
|----------|----------|
| `Port 3000 already in use` | Cambiar `PORT=3001` en `.env` |
| `Redis connection refused` | Ejecutar `docker run -d -p 6379:6379 redis:7` |
| `Certificate not found` | Ejecutar `npm run generate:certs` |
| `Invalid IdP config` | Verificar certificado IdP en ruta correcta |
| `Clock skew error` | Sincronizar reloj: `timedatectl status` |

---

## Próximos pasos

1. [ ] Terminar la integración con Azure AD / Okta
2. [ ] Hacer el primer login real
3. [ ] Revisar los logs de auditoría
4. [ ] Configurar PostgreSQL
5. [ ] Integrar un segundo IdP

---

## Comandos útiles

```bash
# Desarrollar
npm run dev

# Compilar
npm run build

# Testing
npm test

# Linting
npm run lint

# Ver estructura
tree -I 'node_modules|dist|coverage' src

# Generar certificados nuevos
rm -rf certificates/*
npm run generate:certs
```

### Archivos Clave

- **main.ts** - Entry point
- **src/infrastructure/saml/SAMLAdapter.ts** - Core SAML
- **src/interfaces/http/controllers/AuthController.ts** - Endpoints
- **src/infrastructure/config/idp-configs/** - Configuraciones IdP

---

## Checklist de setup

- [ ] `npm install` completado
- [ ] Certificados generados (`certificates/sp.crt`, `certificates/sp.key`)
- [ ] Redis corriendo
- [ ] `.env` configurado
- [ ] `npm run dev` sin errores
- [ ] `http://localhost:3000/health` retorna 200
- [ ] Metadata descargable desde `/saml/metadata`
- [ ] Primer IdP configurado (Azure AD / Okta)
- [ ] Primer login exitoso
- [ ] Sesión activa tras login

---

## Atajos de desarrollo

```bash
# Terminal 1: Redis
docker run -it -p 6379:6379 redis:7

# Terminal 2: App en watch mode
npm run dev

# Terminal 3: Tests
npm test
```

Ver [ARCHITECTURE.md](docs/ARCHITECTURE.md) para la estructura del proyecto.
