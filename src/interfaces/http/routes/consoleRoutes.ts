// Consola de administración — /admin/console
//
// Son archivos estáticos sin datos: todo lo que muestran sale de la API
// /admin/*, que es la que exige la clave.

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { FastifyInstance } from 'fastify';

// Misma profundidad en src/ y en dist/.
const publicDir = fileURLToPath(new URL('../../../../public/', import.meta.url));

const FILES = [
  ['/', 'console.html', 'text/html; charset=utf-8'],
  ['/console.css', 'console.css', 'text/css; charset=utf-8'],
  ['/console.js', 'console.js', 'text/javascript; charset=utf-8'],
] as const;

export async function consoleRoutes(fastify: FastifyInstance) {
  for (const [route, file, contentType] of FILES) {
    const content = readFileSync(publicDir + file);
    fastify.get(route, async (_request, reply) =>
      reply.type(contentType).header('Cache-Control', 'no-cache').send(content)
    );
  }
}
