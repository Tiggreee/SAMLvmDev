// Solicitud SAML pendiente de respuesta.
//
// El IdP devuelve la respuesta como un POST desde otro sitio, y en ese POST el
// navegador no envía la cookie de sesión (SameSite=Lax). La solicitud pendiente
// viaja por ello en una cookie propia, firmada y de vida corta, con
// SameSite=None, que es la única que necesita acompañar ese POST.

import { FastifyReply, FastifyRequest } from 'fastify';

const COOKIE = 'saml_request';
const OPTIONS = { path: '/', httpOnly: true, secure: true, sameSite: 'none' } as const;

export interface PendingRequest {
  idp?: string;
  requestId?: string;
  relayState?: string;
}

export function rememberRequest(reply: FastifyReply, pending: PendingRequest): void {
  reply.setCookie(COOKIE, JSON.stringify(pending), { ...OPTIONS, signed: true, maxAge: 600 });
}

export function forgetRequest(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, OPTIONS);
}

export function pendingRequest(request: FastifyRequest, samlResponse: string): PendingRequest {
  const fromSession = {
    idp: request.session?.idp,
    requestId: request.session?.samlRequestId,
    relayState: request.session?.relayState,
  };
  if (fromSession.requestId) return fromSession;

  // Una respuesta no solicitada (IdP-initiated) no se ata a una solicitud pendiente.
  const solicited = /InResponseTo\s*=\s*["'][^"']/.test(Buffer.from(samlResponse, 'base64').toString('utf-8'));
  const raw = request.cookies[COOKIE];
  if (!solicited || !raw) return fromSession;

  const cookie = request.unsignCookie(raw);
  return cookie.valid && cookie.value ? (JSON.parse(cookie.value) as PendingRequest) : fromSession;
}
