// Imprime secretos nuevos con formato de .env. No los guarda en ningún lado.
//   npm run -s generate:secrets >> .env

import { generateKeyPairSync, randomBytes } from 'node:crypto';

const random = () => randomBytes(32).toString('base64url');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

console.log(`SESSION_SECRET=${random()}
ADMIN_API_KEY=${random()}
METRICS_TOKEN=${random()}
POSTGRES_PASSWORD=${random()}
OIDC_SIGNING_KEY=${Buffer.from(pem).toString('base64')}`);
