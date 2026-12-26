import '@fastify/session';

declare module '@fastify/session' {
  interface FastifySessionObject {
    // Apunta a la sesión del servidor, que es la que manda.
    samlSessionId?: string;
    isAdmin?: boolean;
  }
}
